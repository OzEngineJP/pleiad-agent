import { resolveContext } from "../context/context-resolver.mjs";
import { buildSystemMessage, refreshSystemMessageSkills, refreshSystemMessageRules } from "./prompt-builder.mjs";
import { executeToolCall, getToolDefinitions, isMutationTool, validateToolArgs, DEFERRED_TOOL_NAMES } from "../tools/registry.mjs";
import { createSessionId, saveSessionState } from "../session/store.mjs";
import { EventLog, readEventLog } from "../session/event-log.mjs";
import { writeArchivedSnapshot, readSnapshot, SnapshotThrottle } from "../session/snapshot.mjs";
import { migrateLegacyFormatIfNeeded } from "../session/migration.mjs";
import { createChildAgentManager } from "./child-agent.mjs";
import { createWakeSupervisor } from "./wake-supervisor.mjs";
import { PromptQueue } from "./prompt-queue.mjs";
import { hasMutationToolResult, requiresFileMutation } from "./intent.mjs";
import { McpToolRegistry } from "../mcp/registry.mjs";
import { getProxyAwareFetch } from "../safety/proxy-fetch.mjs";
import { ApprovalCoordinator, ApprovalParkSignal, requestApproval } from "../safety/approval.mjs";
import { InteractionCoordinator } from "../runtime/interaction.mjs";
import { compactMessages, getCompactConfig, getCompactStatus, resolveTailStart, shouldAutoCompact } from "../session/compactor.mjs";
import { shrinkMessages } from "../session/compaction-content.mjs";
import { combinePatterns } from "../session/redaction.mjs";
import { getEncryptionKey } from "../session/encryption.mjs";
import {
  buildToolMessage,
  canWriteFiles,
  createToolLoopExceededResponse,
  describeTurnAbort,
  emitUsageRecorded,
  executeModelRound,
  executeToolsRound,
  handleModelResponseWithoutTools,
  hasToolCalls,
  isToolRoundAllowed
} from "./turn-orchestrator.mjs";
import { USER_INTERRUPT_CODE, USER_INTERRUPT_MESSAGE, createUserInterruptAbort } from "./abort.mjs";
import { randomUUID } from "node:crypto";
import { EventBus } from "../core/events/bus.mjs";
import { createEvent } from "../core/events/types.mjs";
import { createMessage, messageContentToText } from "../core/types/message.mjs";
import { messagesFromEvents } from "../core/projections/messages.mjs";
import { stripSystemReminders } from "../core/projections/transcript.mjs";
import { isToolResult } from "../core/types/tool-result.mjs";
import { createUsageTracker } from "../usage-tracker.mjs";
import { PlanMode, buildDeferredToolResult } from "./plan-mode.mjs";
import { TodoStore } from "../todos/store.mjs";
import { resolveActiveModel } from "../config/active-model.mjs";
import { HookRunner } from "../hooks/runner.mjs";
import { compactMessagesLlm } from "../compactor/llm-summary.mjs";
import { runProvider } from "../providers/index.mjs";
import { PROMPT_CACHE_TTL_MS, reusesPromptCache } from "../providers/format/prompt-cache.mjs";
import { getSharedJobRegistry } from "../jobs/delegated-jobs.mjs";

// Every blocking user-interaction request — approval kind included — is a
// terminal turn action: record the widget, wind the turn down, and resume the
// conversation as a new turn when the answer arrives. Only an explicit
// `blocking: false` request stays a fire-and-forget nudge (no wind-down).

/**
 * AgentSession — runs a single agent conversation session.
 *
 * Phase 4: events.jsonl is the source of truth. Approval requests now flow
 * through `ApprovalCoordinator` (no stdin in core), `flushEventLog()`
 * drains the append queue before snapshots, and `initialize()` replays
 * trailing events.jsonl entries on resume.
 */
export class AgentSession {
  constructor({
    settings,
    cwd = process.cwd(),
    sessionId = createSessionId(),
    messages = [],
    title = null,
    depth = 0,
    mcpRegistry = null,
    approvalRequester = null,
    interactionRequester = null,
    toolGuard = null,
    hooksRunner = null,
    refreshSystemPromptOnResume = false,
    approvalCoordinator = null,
    events = new EventBus(),
    origin = null,
    // Whether a UIR (request_user_action) surface can actually answer this
    // session. true only for serve-hosted sessions (chat / Slack); false for
    // one-shot `pleiad-agent -p` run-loop workers and the TUI, which have no
    // interaction surface. When false, request_user_action returns a `skipped`
    // result immediately instead of recording a request nobody can ever answer
    // (the worker then falls back to prose elicitation per the task SKILLs).
    interactive = false,
    // Run-loop hearing return mode (§6 rework). Historically this made ONLY
    // run-loop workers record-and-return on request_user_action; ADR 0037 D1
    // (Phase 2) made record-and-return the universal semantics, so the flag no
    // longer changes UIR behaviour. It is kept as a session tag (sticky across
    // resume, threaded from serve's ?hearingMode=return) because the serve /
    // run-loop plumbing still reads it to describe the session.
    hearingReturnMode = false,
    // event-wake (issue #143): whether this session owns a wake supervisor —
    // the thing that re-starts the conversation when background work settles
    // after the turn ended. false for sessions nobody could ever deliver a wake
    // turn to (a forked child agent, a one-shot programmatic run), and for
    // tests that want the plain turn lifecycle.
    wake = true,
    allowedTools = null,
    stableClientMessageIds = false
  }) {
    this.settings = settings;
    this.cwd = cwd;
    this.sessionId = sessionId;
    this.messages = normalizeIncomingMessages(messages, sessionId);
    this.title = title;
    this.depth = depth;
    // Full catalog. Settings-dependent filtering (view_image / ask_image —
    // which depend on the provider's vision config) happens PER TURN in
    // executeModelRound, because settings hot-reload (config/hot-reload.mjs)
    // mutates `this.settings` in place mid-session: a list frozen here would
    // keep offering view_image after the main provider turned text-only.
    // Settings also feed the display-tool availability probe (ADR 0030 D5):
    // settings.tools.browser overrides count toward web_browser availability.
    this.allowedTools = allowedTools === null ? null : new Set(allowedTools);
    this.stableClientMessageIds = stableClientMessageIds;
    this.refreshSystemPromptOnResume = refreshSystemPromptOnResume;
    this.tools = getToolDefinitions({ settings }).filter(tool => !this.allowedTools || this.allowedTools.has(tool.function.name));
    // Deferred-tool tier (token reduction): names the session has loaded via
    // `load_tools` OR by calling a deferred tool directly. Append-only, in
    // load order — executeModelRound appends these schemas after the stable
    // core list, so the tools-array prefix stays byte-identical across
    // rounds (prompt-cache friendly). Persisted in the snapshot.
    this.loadedTools = [];
    this.events = events;
    this.eventLog = null;
    this.eventCount = 0;
    this.eventLogSubscriber = null;
    this.appendQueue = [];
    this.encryptionKey = null;
    this.redactionPatterns = combinePatterns(settings?.session?.redaction?.patterns ?? []);
    this.snapshotThrottle = new SnapshotThrottle({
      intervalEvents: settings?.session?.snapshot?.intervalEvents,
      intervalMs: settings?.session?.snapshot?.intervalMs
    });
    this.childAgentManager = createChildAgentManager({
      settings,
      cwd,
      runAgentImpl: runAgentFromSession
    });
    this.mcpRegistry = mcpRegistry;
    this.mcpStarted = false;
    this.approvalCoordinator = approvalCoordinator
      ?? new ApprovalCoordinator({ events, settings, defaultMode: settings?.approvalMode ?? "auto-readonly" });
    // ADR 0037 D1 — parked tool approvals. A mid-turn "ask" verdict no longer
    // blocks a Promise on the coordinator: the requester registers an entry
    // here (persisted in the snapshot — the checkpoint), throws
    // ApprovalParkSignal so the tool settles as a "parked" placeholder, and
    // runTurn winds the turn down. `resolveParkedApproval` later re-drives the
    // tool and the remaining rounds. Map<requestId, ParkedApproval>.
    this.parkedApprovals = new Map();
    // requestIds parked DURING THE CURRENT round — the turn wind-down trigger
    // (mirror of pausedForInput). Reset at every turn/continuation start.
    this.pausedForApproval = null;
    // The current/most-recent turn's user-message id — parked entries carry it
    // so the continuation's lifecycle events reference the right turn.
    this.currentTurnMessageId = null;
    // The most recent turn's provider seam (tests script rounds through it) so
    // a parked continuation stays on the same provider. Null in production.
    this.turnRunProviderImpl = null;
    this.approvalRequester = approvalRequester ?? createParkingApprovalRequester({ session: this });
    // UIR (User Interaction Request) coordinator — generic, non-gated round-trip
    // for request_user_action. Separate from approvals (which keep their 3-value
    // gate semantics). Shares the same EventBus.
    this.interactionCoordinator = new InteractionCoordinator({ events });
    this.interactive = interactive === true;
    this.interactionRequester = interactionRequester;
    this.toolGuard = toolGuard;
    // §6: run-loop hearing return mode. See constructor doc above. Sticky for
    // the session's life so a resumed worker (run loop resume) keeps it.
    this.hearingReturnMode = hearingReturnMode === true;
    // Set by the request_user_action requester when a UIR was deferred (recorded
    // + turn asked to end) in return mode. runServeWorker reads it off the
    // session via the forwarded interaction.requested event; this field is the
    // in-process mirror so the same-process callers (tests, TUI) can observe it.
    this.pausedForInput = null;
    this.initialized = false;
    this.interruptRequested = false;
    // Mid-turn user messages parked by the serve `steer` command, folded into
    // the running turn at the next round boundary (#drainPendingSteer). FIFO —
    // two messages typed in a row must reach the model in that order.
    this.pendingSteer = [];
    this.origin = typeof origin === "string" && origin.length > 0 ? origin : null;
    this.sessionContext = null;
    // True while runTurn is executing. Surfaced through session.resumed so a
    // page reload / history-load can re-render the in-progress UI (Stop button)
    // for a turn that's still going inside this session.
    this.runningTurn = false;
    this.promptQueue = new PromptQueue(this, (prompt, options) => this.#runSingleTurn(prompt, options));
    this.saveChain = Promise.resolve();
    // event-wake (issue #143): the per-session supervisor that turns "a
    // background child / run settled while nothing was listening" into a fresh
    // turn. Created here (one per session, keyed by this session's id) and
    // subscribed immediately — a settle can land before the first turn even
    // ends. The default injector is a plain runTurn; surfaces that own their own
    // input queue (the TUI) swap it with setInjector().
    this.wakeSupervisor = wake === false
      ? null
      : createWakeSupervisor({
        sessionId: this.sessionId,
        injectTurn: (text) => this.runTurn(text, { wake: true }),
        isTurnRunning: () => this.runningTurn || this.promptQueue.active,
        onError: (error, context) => {
          console.warn(`[wake] injection failed (${context?.phase ?? "?"}): ${error?.message ?? error}`);
        }
      }).start();
    // Per-turn tool policy supplied via runTurn options (currently only
    // "read-only"). When set, executeModelRound narrows the tool list it
    // offers the model and #executeUnhookedToolCall skips any mutation tool
    // as defense-in-depth. Reset to null in runTurn's finally.
    this.activeToolPolicy = null;
    // Per-turn approval-mode override supplied via runTurn options. Takes
    // precedence over settings.approvalMode for the duration of the turn (used
    // by the run-loop worker path to force "full-auto" — a programmatic worker
    // session has no approval-UI receiver, so blocking on approval would freeze
    // the turn until timeout). Reset to null in runTurn's finally. deny rules
    // still win regardless (ApprovalCoordinator evaluates deny first).
    this.activeApprovalMode = null;
    // A caller-supplied system-prompt addendum (e.g. the setup wizard's
    // persona) is folded into the session's system message exactly once.
    this.systemPromptAppendApplied = false;
    // Aborts the in-flight provider call (HTTP stream / cli-agent spawn).
    // Recreated each turn so a fresh runTurn isn't pre-aborted by a previous
    // interrupt. abort() flips both interruptRequested (between-round signal
    // checked by the orchestrator) and this controller (mid-call kill switch).
    this.turnAbortController = null;
    this.planMode = new PlanMode({
      session: this,
      active: settings?.plan?.enabled === true || settings?.planMode === true
    });
    this.todoStore = new TodoStore({ session: this });
    this.memorySnapshot = null;
    this.hooksRunner = hooksRunner ?? new HookRunner({ session: this, hooks: settings?.hooks });
    createUsageTracker({ session: this });
  }

  async #buildSystemMessage(context, memorySnapshot = null) {
    const instructionTruncations = [];
    const message = await buildSystemMessage({
      cwd: this.cwd,
      context,
      sessionId: this.sessionId,
      memorySnapshot,
      onInstructionTruncated: (truncation) => instructionTruncations.push(truncation)
    });
    return { message, instructionTruncations };
  }

  async initialize() {
    if (this.initialized) return this;
    if (this.settings.session?.enabled !== false) {
      await migrateLegacyFormatIfNeeded();
      this.encryptionKey = await getEncryptionKey({ settings: this.settings });
      this.eventLog = new EventLog({
        sessionId: this.sessionId,
        redactionPatterns: this.redactionPatterns,
        encryptionKey: this.encryptionKey
      });
      this.#wireEventLogSubscriber();
    }
    await this.startMcpTools();
    // Even when the bridge pre-loaded `messages` from the snapshot, we still
    // need to walk events.jsonl past `snapshot.eventCount` so a mid-turn
    // crash (snapshot only saw the system message, but the prompt + partial
    // assistant output landed in the event log) recovers the visible
    // transcript. The previous behavior — skipping #restoreFromPersistence
    // entirely when any messages were pre-loaded — left the chat panel
    // blank for any session that died before its first save tick.
    if (this.settings.session?.enabled !== false) {
      const restored = await this.#restoreFromPersistence({ preserveLoadedMessages: this.messages.length > 0 });
      if (restored) {
        const refreshed = await this.#refreshSkillsSection();
        this.events.emit(createEvent("session.resumed", {
          sessionId: this.sessionId,
          from: { eventCount: this.eventCount, snapshotId: restored.snapshotId ?? undefined },
          ...(refreshed.instructionTruncations.length > 0 ? { instructionTruncations: refreshed.instructionTruncations } : {})
        }));
        // The UI clears transient state (todos, plan, usage) on session.resumed,
        // so we must re-announce restored state afterward.
        if (this.todoStore.todos.length > 0) {
          this.events.emit(createEvent("todos.updated", {
            sessionId: this.sessionId,
            todos: this.todoStore.todos.map((t) => ({ ...t }))
          }));
        }
        if (this.planMode.queue.length > 0) {
          for (const entry of this.planMode.queue) {
            this.events.emit(createEvent("plan.queued", {
              sessionId: this.sessionId,
              entryId: entry.entryId,
              kind: entry.name,
              summary: entry.summary
            }));
          }
        }
        this.initialized = true;
        return this;
      }
    }
    if (this.messages.length === 0) {
      const context = await resolveContext({ cwd: this.cwd, settings: this.settings });
      this.memorySnapshot = await loadAndAnnounceMemory(this);
      const { message, instructionTruncations } = await this.#buildSystemMessage(context, this.memorySnapshot);
      this.messages.push(message);
      this.events.emit(createEvent("session.created", {
        sessionId: this.sessionId,
        cwd: this.cwd,
        provider: this.settings.defaultProvider,
        model: resolveActiveModel(this.settings),
        compatibilityMode: context.compatibilityMode,
        ...(instructionTruncations.length > 0 ? { instructionTruncations } : {})
      }));
      await this.save();
    } else {
      const refreshed = await this.#refreshSkillsSection();
      this.events.emit(createEvent("session.resumed", {
        sessionId: this.sessionId,
        from: { eventCount: this.eventCount },
        ...(refreshed.instructionTruncations.length > 0 ? { instructionTruncations: refreshed.instructionTruncations } : {})
      }));
    }
    this.initialized = true;
    return this;
  }

  async #refreshSkillsSection() {
    try {
      const systemMessage = this.messages.find((message) => message?.role === "system" && !message.compacted);
      if (this.refreshSystemPromptOnResume) {
        const context = await resolveContext({ cwd: this.cwd, settings: this.settings });
        const { message: fresh, instructionTruncations } = await this.#buildSystemMessage(context);
        if (systemMessage) systemMessage.content = fresh.content;
        else this.messages.unshift(fresh);
        return { instructionTruncations };
      }
      if (!systemMessage) return { instructionTruncations: [] };
      const context = await resolveContext({ cwd: this.cwd, settings: this.settings });
      refreshSystemMessageSkills(systemMessage, context.skills);
      refreshSystemMessageRules(systemMessage, context.rules);
    } catch {
      // Skills/rules freshness is an enhancement; resume must not fail because of it.
    }
    return { instructionTruncations: [] };
  }

  /**
   * Phase 4 (E-2): replay snapshot + trailing events.jsonl into messages.
   * Returns null if no snapshot was found, or `{ snapshotId }` on success.
   *
   * When the caller already pre-loaded messages from disk (e.g. the serve
   * bridge's `defaultSessionFactory` passed `messages: state.messages`),
   * pass `preserveLoadedMessages: true` so we don't clobber them with the
   * snapshot's own list before replaying trailing events. Either way we
   * still walk events.jsonl past `snapshot.eventCount` so a mid-turn crash
   * recovers the user prompt + partial assistant output.
   */
  async #restoreFromPersistence({ preserveLoadedMessages = false } = {}) {
    const snapshot = await readSnapshot({ sessionId: this.sessionId, encryptionKey: this.encryptionKey });
    if (!snapshot) return null;
    this.historyBase = snapshot.historyBase;
    if (!preserveLoadedMessages) {
      this.messages = Array.isArray(snapshot.messages) ? snapshot.messages.slice() : [];
    }
    const allEvents = await readEventLog({ sessionId: this.sessionId, encryptionKey: this.encryptionKey });
    this.eventCount = allEvents.length;
    const snapshotEventCount = Number.isFinite(snapshot.eventCount) ? Number(snapshot.eventCount) : 0;
    this.promptQueue.items = Array.isArray(snapshot.pendingPrompts) ? snapshot.pendingPrompts : [];
    if (allEvents.length > snapshotEventCount) {
      const trailing = allEvents.slice(snapshotEventCount);
      for (const event of trailing) {
        if (event.type === "prompt.queue.updated" && Array.isArray(event.prompts)) {
          const previous = new Map(this.promptQueue.items.map(item => [item.id, item]));
          this.promptQueue.items = event.prompts.map(item => ({
            id: item.id, prompt: item.prompt,
            options: { ...previous.get(item.id)?.options }
          }));
        }
      }
      const projected = messagesFromEvents(trailing);
      if (projected.length > 0) {
        this.messages.push(...projected);
      }
    }

    // Restore in-memory state from snapshot (no events emitted yet — the
    // caller in initialize() will re-announce after session.resumed).
    if (Array.isArray(snapshot.todos) && snapshot.todos.length > 0) {
      this.todoStore.todos = snapshot.todos.map((t) => ({ ...t }));
    }
    if (snapshot.planMode && typeof snapshot.planMode === "object") {
      this.planMode.active = snapshot.planMode.active === true;
      this.planMode.queue = Array.isArray(snapshot.planMode.queue)
        ? snapshot.planMode.queue.filter((e) => e && typeof e === "object").map((e) => ({ ...e }))
        : [];
    }
    if (Array.isArray(snapshot.alwaysAllow) && snapshot.alwaysAllow.length > 0) {
      for (const kind of snapshot.alwaysAllow) {
        if (typeof kind === "string") {
          this.approvalCoordinator.alwaysAllow.add(kind);
        }
      }
    }
    if (Array.isArray(snapshot.loadedTools)) {
      // Deferred-tool tier: restore so a resumed session keeps the schemas
      // it had already loaded (otherwise the model would silently lose
      // tools it used before the restart).
      this.loadedTools = snapshot.loadedTools.filter((name) => typeof name === "string");
    }
    if (Array.isArray(snapshot.parkedApprovals) && snapshot.parkedApprovals.length > 0) {
      // ADR 0037 D1: restore parked tool approvals so a decision arriving
      // after a Pod restart still finds its checkpoint. The serve bridge
      // replays approval.requested from listParkedApprovals() on attach, so
      // reconnecting clients rebuild their cards too.
      for (const entry of snapshot.parkedApprovals) {
        if (entry && typeof entry.requestId === "string" && entry.requestId.length > 0) {
          this.parkedApprovals.set(entry.requestId, { ...entry });
        }
      }
    }
    if (Array.isArray(snapshot.delegatedJobs) && snapshot.delegatedJobs.length > 0) {
      // ADR 0037 D4: rehydrate this session's delegated jobs (background
      // run_shell / spawn_agent) into the shared registry so shell_job /
      // status queries after a Pod restart answer truthfully — a job that was
      // 'running' is restored as failed ("lost to an agent restart") instead
      // of vanishing into "unknown shellId". Id-collision-safe (live wins).
      try {
        getSharedJobRegistry().rehydrateJobs(snapshot.delegatedJobs);
      } catch { /* best-effort: job rehydration must never block resume */ }
    }
    if (Array.isArray(snapshot.usageEvents) && snapshot.usageEvents.length > 0) {
      // Re-create usage tracker with saved events so cumulative totals are correct
      if (typeof this.usageTracker?.dispose === "function") {
        this.usageTracker.dispose();
      }
      createUsageTracker({ session: this, initialEvents: snapshot.usageEvents });
    }

    return { snapshotId: snapshot.snapshotId ?? null };
  }

  #wireEventLogSubscriber() {
    if (this.eventLogSubscriber || !this.eventLog) return;
    const handler = (event) => {
      this.eventCount += 1;
      const promise = this.eventLog.append(event).catch(() => {});
      this.appendQueue.push(promise);
      promise.finally(() => {
        const idx = this.appendQueue.indexOf(promise);
        if (idx >= 0) this.appendQueue.splice(idx, 1);
      });
    };
    this.events.on("*", handler);
    this.eventLogSubscriber = handler;
  }

  /**
   * Phase 4 (E-4): drain pending event-log appends. Callers can `await` this
   * before reading the file directly to avoid races. `save()` calls it before
   * writing the snapshot.
   */
  async flushEventLog() {
    while (this.appendQueue.length > 0) {
      const pending = this.appendQueue.slice();
      await Promise.allSettled(pending);
    }
  }

  /**
   * Resolve a pending approval request. Adapters call this in response to
   * `approval.requested`. Decision is one of "allow" | "deny" | "always-allow".
   */
  resolveInteraction(requestId, response) {
    return this.interactionCoordinator.resolveInteraction(requestId, response, { sessionId: this.sessionId });
  }

  /**
   * Session-level UIR requester wired into executeToolCall on interactive
   * sessions. ADR 0037 D1 (Phase 2): EVERY blocking request_user_action —
   * every kind, every surface — is record-and-return: it records the request
   * (emits interaction.requested for the surface to persist/render), captures
   * the requestId, stamps `pausedForInput` so runTurn deterministically winds
   * the turn down, and returns a deferred marker instructing the model to stop
   * — the surface resumes the conversation in a NEW turn once the user
   * answers (chat/Slack/Discord inject the answer; run-loop workers resume via
   * `run loop resume`). Only an explicit `blocking: false` call remains a
   * fire-and-forget nudge (emit + continue, no wind-down). Not #private so it
   * is unit-testable in isolation.
   */
  async requestUserInteraction({ kind, summary, spec, blocking } = {}) {
    if (blocking === false) {
      // Fire-and-forget nudge: record + continue the turn.
      return this.interactionCoordinator.request({
        kind, summary, spec, blocking: false, sessionId: this.sessionId
      });
    }
    const r = await this.interactionCoordinator.request({
      kind, summary, spec, blocking: false, sessionId: this.sessionId
    });
    const requestId = r && typeof r === "object" ? r.requestId : null;
    this.pausedForInput = {
      requestId,
      kind,
      ...(summary ? { summary } : {}),
      ...(spec && typeof spec === "object" ? { spec } : {})
    };
    return { requestId, blocking: false, deferred: true };
  }

  approve(requestId, decision) {
    // ADR 0037 D1: a parked approval (mid-turn ask that folded the turn)
    // resolves through the checkpoint/park machinery — apply the decision,
    // re-drive the tool, and continue the turn's remaining rounds detached.
    if (this.parkedApprovals?.has?.(requestId)) {
      return this.resolveParkedApproval(requestId, decision);
    }
    // Legacy blocking round-trip (non-turn contexts: TUI pre-gates, ad-hoc).
    return this.approvalCoordinator.resolve(requestId, decision, { sessionId: this.sessionId });
  }

  /**
   * ADR 0037 D5: snapshot descriptors of every parked approval so the serve
   * bridge can replay `approval.requested` to a (re)attaching client — this is
   * what restores approval cards across reload AND Pod restart (the entries
   * themselves are restored from the session snapshot).
   */
  listParkedApprovals() {
    return [...this.parkedApprovals.values()].map((e) => ({
      requestId: e.requestId,
      kind: e.kind,
      summary: e.summary ?? "",
      payload: e.payload,
      sessionId: this.sessionId
    }));
  }

  /**
   * Resolve a parked tool approval (ADR 0037 D1 — the resume half of
   * checkpoint/park). Applies the decision NOW (entry consumed, always-allow
   * recorded, approval.resolved broadcast) and re-drives the tool + the
   * turn's remaining rounds DETACHED — the caller (bridge `approve` command /
   * TUI prompt) gets a prompt accepted/rejected answer while the continuation
   * streams as normal session events.
   *
   * Returns false when the requestId is unknown (already resolved / never
   * parked here) or a turn is currently running (the continuation cannot
   * safely interleave — the caller retries once the turn settles).
   */
  resolveParkedApproval(requestId, decision) {
    const entry = this.parkedApprovals.get(requestId);
    if (!entry) return false;
    if (this.runningTurn) return false;
    const normalized = decision === "allow" || decision === "always-allow" || decision === "deny"
      ? decision
      : "deny";
    this.parkedApprovals.delete(requestId);
    if (normalized === "always-allow") this.approvalCoordinator.alwaysAllow.add(entry.kind);
    this.events.emit(createEvent("approval.resolved", {
      sessionId: this.sessionId,
      requestId,
      decision: normalized
    }));
    // Detached: the tool re-drive + remaining rounds can run for minutes; the
    // resolver must answer promptly. Errors surface as turn.failed inside.
    void this.#resumeParkedApproval(entry, normalized).catch((error) => {
      console.warn(`[approval] parked resume failed (${requestId}): ${error?.message ?? error}`);
    });
    return true;
  }

  /**
   * Re-drive a parked tool call after the user's decision, then continue the
   * folded turn's remaining rounds. allow/always-allow executes the tool for
   * real (per-call full-auto — the user just approved THIS call; deny rules
   * still win inside evaluate()); deny settles it as the standard skipped
   * result so the model can adapt. Either way the parked placeholder
   * tool_result is REPLACED IN PLACE (a second tool message for the same
   * toolCallId would be a provider-invalid transcript).
   */
  async #resumeParkedApproval(entry, decision) {
    if (!this.initialized) await this.initialize();
    // plan_apply parks have no tool message — they gate the plan queue itself.
    if (entry.kind === "plan_apply") {
      if (decision === "deny") {
        this.planMode.discard("user-rejected");
      } else {
        await this.planMode.apply({
          executeImpl: async (planEntry) => this.executeSingleToolCall({
            id: planEntry.entryId,
            name: planEntry.name,
            args: planEntry.args
          })
        });
      }
      await this.save({ force: true });
      return;
    }

    const located = this.#findParkedToolCall(entry.requestId);
    if (!located) {
      // The placeholder vanished (compaction ate it / foreign snapshot edit /
      // a tool that swallowed the park signal and settled with its own error
      // result). Nothing to re-drive, but the turn is still folded — persist
      // the consumed entry and, when no other park holds it, continue the
      // rounds so the conversation doesn't dangle (the model adapts to
      // whatever result the transcript actually carries).
      await this.save({ force: true });
      if (this.parkedApprovals.size === 0) {
        await this.#continueParkedRounds(entry.turnMessageId ?? null);
      }
      return;
    }
    const { toolMessage, toolUse } = located;
    const toolCall = { id: toolUse.toolCallId, name: toolUse.name, args: toolUse.args ?? {} };

    let toolResult;
    if (decision === "deny") {
      toolResult = {
        id: toolCall.id,
        name: toolCall.name,
        ok: true,
        result: {
          kind: entry.kind === "mcp" ? "mcp" : (toolCall.name === "run_shell" ? "run_shell" : "write_file"),
          summary: `Skipped (user denied approval): ${toolCall.name}`,
          data: { skipped: true, tool: toolCall.name, error: "User denied approval", approvalRequestId: entry.requestId }
        }
      };
    } else {
      // Per-call grant: the user approved THIS tool call, so run it under
      // full-auto for the duration of the replay (deny rules still win —
      // evaluate() checks them first regardless of mode).
      const prevMode = this.activeApprovalMode;
      this.activeApprovalMode = "full-auto";
      this.events.emit(createEvent("tool.call.started", {
        sessionId: this.sessionId,
        toolCallId: toolCall.id,
        name: toolCall.name
      }));
      try {
        const result = await this.executeSingleToolCall(toolCall);
        toolResult = { id: toolCall.id, name: toolCall.name, ok: true, result };
      } catch (error) {
        toolResult = { id: toolCall.id, name: toolCall.name, ok: false, error: error?.message ?? String(error) };
      } finally {
        this.activeApprovalMode = prevMode ?? null;
      }
    }

    // In-place replacement: build the real tool message (same event side
    // effects as the normal append path) and swap its content onto the parked
    // placeholder message so transcript position + toolCallId pairing hold.
    const replacement = buildToolMessage({ session: this, toolResult });
    toolMessage.content = replacement.content;
    await this.save({ force: true });

    // Other approvals from the same round still parked → stay folded until the
    // last decision lands; the final resolve drives the continuation.
    if (this.parkedApprovals.size > 0) return;
    await this.#continueParkedRounds(entry.turnMessageId ?? null);
  }

  /**
   * Locate the parked placeholder tool message (by its approvalRequestId
   * marker) and the paired assistant tool_use block carrying name+args.
   */
  #findParkedToolCall(requestId) {
    for (let i = this.messages.length - 1; i >= 0; i -= 1) {
      const message = this.messages[i];
      if (message?.role !== "tool" || !Array.isArray(message.content)) continue;
      const block = message.content.find((b) => b?.kind === "tool_result"
        && b.result?.data?.parked === true
        && b.result?.data?.approvalRequestId === requestId);
      if (!block) continue;
      const toolCallId = block.toolCallId ?? message.toolCallId;
      for (let j = i - 1; j >= 0; j -= 1) {
        const candidate = this.messages[j];
        if (candidate?.role !== "assistant" || !Array.isArray(candidate.content)) continue;
        const toolUse = candidate.content.find((b) => b?.kind === "tool_use" && b.toolCallId === toolCallId);
        if (toolUse) return { toolMessage: message, toolUse };
      }
      return null;
    }
    return null;
  }

  /**
   * Continue a parked turn's remaining rounds from the checkpoint (the saved
   * transcript now ending with the real tool result). Same lifecycle discipline
   * as runTurn — re-entrancy guard, fresh abort controller, idle watchdog —
   * but no new user message: the model round simply resumes where the fold
   * happened, so the user sees one continuous turn.
   */
  async #continueParkedRounds(turnMessageId) {
    return this.promptQueue.run(null, { runProviderImpl: this.turnRunProviderImpl }, () => this.#resumeParkedRounds(turnMessageId));
  }

  async resumeToolTurn({ turnMessageId, messageCount, toolCallId, toolPolicy, runProviderImpl, systemPromptAppend }) {
    const messages = this.messages.slice(0, messageCount);
    const start = messages.findIndex(message => message.id === turnMessageId && message.role === "user");
    const assistant = messages.findLast(message => message.role === "assistant");
    const calls = assistant?.content?.filter(block => block.kind === "tool_use") ?? [];
    const completed = new Set(messages.slice(messages.indexOf(assistant) + 1)
      .flatMap(message => message.content ?? []).filter(block => block.kind === "tool_result")
      .map(block => block.toolCallId));
    if (start < 0 || messages.indexOf(assistant) <= start || this.messages.length < messageCount ||
        !calls.some(call => call.toolCallId === toolCallId) || completed.has(toolCallId) ||
        this.messages.slice(messageCount).some(message => message.role === "user")) {
      throw new Error("No matching tool checkpoint");
    }
    return this.promptQueue.run(null, { runProviderImpl }, () => this.#resumeParkedRounds(turnMessageId, {
      runProviderImpl, toolPolicy, systemPromptAppend,
      beforeRounds: async () => {
        this.messages = messages;
        for (const { toolCallId: id, name, args } of calls) {
          if (completed.has(id)) continue;
          const call = { id, name, args };
          let result;
          if (id === toolCallId) {
            try { result = { ...call, ok: true, result: await this.executeSingleToolCall(call) }; }
            catch (error) { result = { ...call, ok: false, error: error.message }; }
          } else {
            result = { ...call, ok: false, error: "Tool was skipped after host restart" };
          }
          this.messages.push(buildToolMessage({ session: this, toolResult: result }));
          if (id === toolCallId) this.events.emit(createEvent("tool.call.completed", {
            sessionId: this.sessionId, toolCallId: id, name, ok: result.ok, result: result.result
          }));
        }
        await this.save({ force: true });
      }
    }));
  }

  async #resumeParkedRounds(turnMessageId, options) {
    if (this.runningTurn) return;
    this.pausedForInput = null;
    this.pausedForApproval = null;
    this.resetInterrupt();
    this.turnAbortController = new AbortController();
    this.runningTurn = true;
    this.turnIdleAborted = false;
    const watchdog = this.#startIdleWatchdog();
    try {
      if (options) {
        this.currentTurnMessageId = turnMessageId;
        this.activeToolPolicy = options.toolPolicy;
        await options.beforeRounds();
        const directive = options.systemPromptAppend?.trim();
        if (directive && !this.systemPromptAppendApplied) this.#applySystemPromptAppend(directive);
      }
      this.fileMutationRetry = { count: 0, lastSignature: null };
      return await this.#runRounds({
        turnUserMessageId: turnMessageId ?? undefined,
        maxToolRounds: this.settings.tools?.maxToolRounds ?? 150,
        needsFileMutation: false,
        turnStartIndex: this.messages.length,
        // Same provider seam the parked turn ran with (test-scripted rounds
        // continue scripted; production is always null → real runProvider).
        runProviderImpl: options?.runProviderImpl ?? this.turnRunProviderImpl ?? undefined
      });
    } catch (error) {
      if (options) throw error;
      // #runRounds already emitted turn.failed; a detached continuation has no
      // caller to rethrow to.
      console.warn(`[approval] parked continuation failed: ${error?.message ?? error}`);
    } finally {
      watchdog.clear();
      this.runningTurn = false;
      this.activeToolPolicy = null;
      this.activeApprovalMode = null;
      // Same as runTurn's finally: a parked continuation IS the turn, so the
      // wake gate opens only when it, too, is done.
      this.wakeSupervisor?.notifyTurnSettled();
    }
  }

  /**
   * Cancel the current turn. Fires both:
   *   - `interruptRequested = true` so the orchestrator stops between rounds
   *   - `turnAbortController.abort()` so any in-flight HTTP stream or
   *     cli-agent spawn that received the signal terminates immediately.
   * Returns true when an abort was registered.
   */
  abort() {
    if (!this.promptQueue.interruptId) this.promptQueue.stopped = true;
    if (this.interruptRequested) return false;
    this.interruptRequested = true;
    try {
      // Abort with a TAGGED reason: undici rejects the in-flight fetch with it,
      // the scheduler settles running tools with it, and run_shell kills its
      // process group on it — so every layer reports the same
      // "Interrupted by user" instead of a raw DOMException.
      this.turnAbortController?.abort(createUserInterruptAbort());
    } catch { /* ignore double-aborts */ }
    return true;
  }

  resetInterrupt() {
    this.interruptRequested = false;
    this.turnAbortController = null;
  }

  /**
   * Park a message the user typed WHILE this turn is running (serve `steer`).
   * The turn folds it in at its next round boundary, so the model answers it
   * inside the same turn instead of after it.
   *
   * Deliberately NOT a runTurn: a concurrent runTurn is rejected
   * (`turn_in_progress`) and a wake is a synthetic turn injected AFTER the
   * current one — neither can reach the model mid-turn.
   *
   * Returns false when no turn is running: there is nothing to steer, and the
   * caller should send the message as a normal turn instead.
   *
   * @param {string} prompt
   * @param {{ clientMessageId?: string | null }} [options]
   * @returns {boolean} true when the message was parked (NOT "the model read it")
   */
  steer(prompt, { clientMessageId = null } = {}) {
    if (typeof prompt !== "string" || prompt.length === 0) {
      throw new TypeError("steer: prompt is required");
    }
    if (!this.runningTurn) return false;
    this.pendingSteer.push({
      prompt,
      clientMessageId: typeof clientMessageId === "string" && clientMessageId ? clientMessageId : null
    });
    return true;
  }

  /**
   * Fold every parked steer message into the conversation, in arrival order.
   * Called at each round boundary (before the model round) so the model sees
   * them right after the last tool results.
   *
   * The emitted `user.prompt.submitted` carries `steer: true` (plus the
   * caller's `clientMessageId`) — display surfaces use it to mark the message
   * as delivered; it is NOT a wake, so no `wake: true` and no synthetic-body
   * handling: this is a real thing the user typed.
   */
  async #drainPendingSteer() {
    if (this.pendingSteer.length === 0) return 0;
    const batch = this.pendingSteer.splice(0);
    for (const parked of batch) {
      const message = createMessage({
        role: "user",
        sessionId: this.sessionId,
        id: this.stableClientMessageIds && parked.clientMessageId ? `host:${parked.clientMessageId}` : undefined,
        content: [{ kind: "text", text: parked.prompt }]
      });
      this.messages.push(message);
      this.events.emit(createEvent("user.prompt.submitted", {
        sessionId: this.sessionId,
        messageId: message.id,
        content: message.content,
        steer: true,
        ...(parked.clientMessageId ? { clientMessageId: parked.clientMessageId } : {})
      }));
    }
    await this.save();
    return batch.length;
  }

  /**
   * Announce steer messages this turn will never read. The `steer` ack means
   * "parked", so the caller believes the message was accepted — if the turn
   * dies (interrupt, failure, round budget) before the next boundary, the only
   * honest thing is to say so with the ids the caller sent, so it can re-send.
   * Silence would strand the message in "delivered, unanswered" forever.
   */
  #dropPendingSteer(reason) {
    if (this.pendingSteer.length === 0) return;
    const dropped = this.pendingSteer.splice(0);
    this.events.emit(createEvent("steer.dropped", {
      sessionId: this.sessionId,
      reason,
      count: dropped.length,
      clientMessageIds: dropped.map((parked) => parked.clientMessageId).filter(Boolean)
    }));
  }

  async startMcpTools() {
    if (!this.mcpRegistry) {
      this.mcpRegistry = new McpToolRegistry({
        sessionId: this.sessionId,
        settings: this.settings,
        cwd: this.cwd,
        // Some runtime environments route outbound traffic through a proxy,
        // while undici's global fetch ignores HTTPS_PROXY. Remote MCP servers
        // are unreachable in those environments without the proxy-aware
        // dispatcher. No-op when no proxy is configured.
        fetchImpl: getProxyAwareFetch()
      });
    }
    if (!this.mcpStarted && typeof this.mcpRegistry.start === "function") {
      await this.mcpRegistry.start();
      this.mcpStarted = true;
    }
    const internalNames = new Set(getToolDefinitions({ settings: this.settings }).map((tool) => tool.function.name));
    const mcpDefs = this.mcpRegistry.getToolDefinitions();
    this.tools = [
      ...this.tools.filter((tool) => internalNames.has(tool.function.name)),
      ...mcpDefs
    ];
  }

  /**
   * Disconnect and re-establish every MCP connection, then rebuild
   * `this.tools` so the next model round ships the updated tool set.
   *
   * The TUI REPL has no settings hot-reload, so `/mcp add|remove` call this
   * after persisting a change to `settings.mcpServers` (see
   * `core/commands/mcp.mjs`). `startMcpTools` reads live `this.settings`, so
   * the caller updates `this.settings.mcpServers` before invoking this.
   *
   * @returns {Promise<void>}
   */
  async reconnectMcpTools() {
    if (this.mcpRegistry) {
      try { await this.mcpRegistry.close(); }
      catch { /* best-effort disconnect */ }
    }
    this.mcpRegistry = null;
    this.mcpStarted = false;
    await this.startMcpTools();
  }

  /**
   * Deferred-tool auto-load: any sighting of a deferred name — via
   * `load_tools` args or a direct call (the model knows the names from the
   * load_tools summary list even without the schema) — marks it loaded so
   * executeModelRound ships the full schema from the next round. Execution
   * itself never depends on this; dispatch accepts every known name.
   */
  #noteDeferredTools(toolCall) {
    const add = (name) => {
      if (DEFERRED_TOOL_NAMES.has(name) && !this.loadedTools.includes(name)) {
        this.loadedTools.push(name);
      }
    };
    if (toolCall?.name === "load_tools") {
      const names = Array.isArray(toolCall.args?.names) ? toolCall.args.names : [];
      for (const name of names) add(name);
    } else if (toolCall?.name) {
      add(toolCall.name);
    }
  }

  async executeSingleToolCall(toolCall, { onProgress = null, signal = null } = {}) {
    // Callers that predate the abort plumbing (plan apply, parked-approval
    // replay) pass no signal — fall back to the live turn's controller so a
    // Stop still reaches the tool.
    const abortSignal = signal ?? this.turnAbortController?.signal ?? null;
    this.#noteDeferredTools(toolCall);
    if (this.planMode?.shouldDefer(toolCall.name, toolCall.args)) {
      // Validate BEFORE queuing: a truncated/invalid write must fail the model
      // now (ok:false, retryable) instead of being queued as a pending plan
      // entry that only throws later at apply time, past the point of recovery.
      validateToolArgs(toolCall.name, toolCall.args);
      const summary = describeToolForPlan(toolCall);
      this.planMode.enqueue({
        name: toolCall.name,
        args: toolCall.args ?? {},
        summary,
        payload: { args: toolCall.args ?? {} }
      });
      return buildDeferredToolResult({ name: toolCall.name, args: toolCall.args, summary });
    }
    if (this.hooksRunner) {
      const preOutcome = await this.hooksRunner.runPreToolUse({ toolName: toolCall.name, args: toolCall.args ?? {}, signal: abortSignal }).catch(() => ({ blocked: false }));
      if (preOutcome?.blocked) {
        return {
          kind: "run_shell",
          summary: `Blocked by hook (exit ${preOutcome.exitCode}): ${toolCall.name}`,
          data: { skipped: true, reason: "hook-blocked", phase: "preToolUse", exitCode: preOutcome.exitCode, tool: toolCall.name }
        };
      }
      if (preOutcome?.updatedInput) toolCall = { ...toolCall, args: preOutcome.updatedInput };
    }
    abortSignal?.throwIfAborted();
    let result;
    try {
      result = await this.#executeUnhookedToolCall(toolCall, { onProgress, signal: abortSignal });
    } catch (error) {
      // ADR 0037 D1: a mid-turn "ask" verdict parks the tool instead of
      // blocking. The requester already registered the parked entry + emitted
      // approval.requested; settle THIS call as a placeholder result carrying
      // the requestId marker (resolveParkedApproval finds and replaces it in
      // place after the user decides). runTurn folds the turn after the round.
      if (error instanceof ApprovalParkSignal) {
        result = this.#buildParkedToolResult(toolCall, error);
      } else {
        throw error;
      }
    }
    if (this.hooksRunner && !result?.data?.parked) {
      const postOutcome = await this.hooksRunner.runPostToolUse({
        toolName: toolCall.name,
        args: toolCall.args ?? {},
        result,
        ok: !result?.data?.skipped,
        signal: abortSignal
      }).catch(() => {});
      if (postOutcome?.additionalContext) result = { ...result, hookContext: postOutcome.additionalContext };
    }
    return result;
  }

  /**
   * The placeholder ToolResult a parked tool call settles with (ADR 0037 D1).
   * `data.parked` + `data.approvalRequestId` are the resume markers; the
   * `note` tells the model the turn is folding so it doesn't improvise around
   * the missing result.
   */
  #buildParkedToolResult(toolCall, signal) {
    const kind = toolCall.name === "run_shell" || toolCall.name === "shell_job"
      ? "run_shell"
      : (this.mcpRegistry?.isMcpTool?.(toolCall.name) ? "mcp" : "write_file");
    return {
      kind,
      summary: `Approval pending: ${toolCall.name}`,
      data: {
        parked: true,
        approvalRequestId: signal.requestId,
        tool: toolCall.name,
        note: "This tool call is awaiting the user's approval and was NOT executed. Your turn is ending now; when the user approves it will run automatically and the conversation will continue with its real result. Do NOT retry it and do NOT assume an outcome."
      }
    };
  }

  async #executeUnhookedToolCall(toolCall, { onProgress = null, signal = null } = {}) {
    // Read-only turns (e.g. the setup wizard's repo-analysis phase) must not
    // run mutation tools even if the model tries. executeModelRound already
    // hides them from the tool list; this is the enforcement backstop and
    // also covers MCP tools (which are treated as mutating).
    if (this.allowedTools && !this.allowedTools.has(toolCall.name)) {
      return { kind: "error", summary: `Tool unavailable: ${toolCall.name}`, data: { reason: "tool-unavailable" } };
    }
    if (this.activeToolPolicy === "read-only" && isMutationTool(toolCall.name)) {
      return {
        kind: toolCall.name === "run_shell" ? "run_shell" : "write_file",
        summary: `Skipped (read-only turn): ${toolCall.name}`,
        data: { skipped: true, reason: "read-only-policy", tool: toolCall.name }
      };
    }
    const requestContext = { toolCallId: toolCall.id, toolName: toolCall.name, signal };
    await this.toolGuard?.(toolCall);
    if (this.mcpRegistry?.isMcpTool(toolCall.name)) {
      // MCP tools skip registry.executeToolCall, so run the same arg check here
      // — otherwise an invalid-args marker (truncated/malformed JSON) would be
      // sent verbatim to the external MCP server AND shown in the approval
      // payload. No schema for MCP tools, so only the marker guard fires; the
      // throw becomes an ok:false result the model can retry.
      validateToolArgs(toolCall.name, toolCall.args);
      const allowed = await this.approvalRequester({
        kind: "mcp",
        summary: toolCall.name,
        mutation: true,
        approvalMode: this.activeApprovalMode ?? this.settings?.approvalMode,
        permissions: this.settings?.permissions,
        payload: { tool: toolCall.name, args: toolCall.args },
        ...requestContext
      });
      if (!allowed) {
        return {
          kind: "mcp",
          summary: `Skipped MCP tool: ${toolCall.name}`,
          data: { skipped: true, error: "User denied approval", tool: toolCall.name }
        };
      }
      const raw = await this.mcpRegistry.callTool(toolCall.name, toolCall.args);
      const ok = !raw?.isError;
      return {
        kind: "mcp",
        summary: `${toolCall.name} ${ok ? "ok" : "failed"}`,
        data: { tool: toolCall.name, response: raw }
      };
    }
    const result = await executeToolCall({
      cwd: this.cwd,
      settings: this.settings,
      name: toolCall.name,
      args: toolCall.args,
      approvalRequester: req => this.approvalRequester({ ...req, ...requestContext }),
      // Per-turn approval-mode override (run-loop worker forces full-auto).
      // executeToolCall's internal `gate` and safe-fetch read this instead of
      // settings.approvalMode directly, so the override reaches EVERY tool's
      // approval decision — not just requester-direct paths. deny rules still
      // win (ApprovalCoordinator evaluates deny first, mode-independent).
      approvalMode: this.activeApprovalMode ?? this.settings?.approvalMode,
      interactionRequester: this.interactionRequester
        ? req => this.interactionRequester({ ...req, ...requestContext })
        : this.interactive ? req => this.requestUserInteraction(req) : null,
      // S-4: `childArgs.signal` is the delegated-job registry's own kill switch
      // (agent-driver). `parentSignal` adds THIS turn's Stop, so interrupting
      // the parent also tears down the child's provider rounds instead of
      // leaving a detached child burning tokens.
      childAgentRunner: (childArgs) => this.childAgentManager.run({
        ...childArgs,
        depth: this.depth,
        parentSignal: signal
      }),
      todoStore: this.todoStore,
      wakeSupervisor: this.wakeSupervisor,
      onProgress,
      // Threaded to the tools that can actually stop (run_shell kills its
      // process group; shell_job wait breaks its poll loop).
      signal,
      // ADR 0037 D4: stamp delegated jobs (background run_shell / spawn_agent)
      // with the owning session so save() can snapshot them per session.
      sessionId: this.sessionId
    });
    if (!isToolResult(result)) {
      throw new TypeError(`executeSingleToolCall: tool "${toolCall.name}" did not return a ToolResult`);
    }
    return result;
  }

  runTurn(prompt, options = {}) {
    return this.promptQueue.run(prompt, options);
  }

  async #runSingleTurn(prompt, {
    maxToolRounds = this.settings.tools?.maxToolRounds ?? 150,
    systemPromptAppend = null,
    toolPolicy = null,
    approvalMode = null,
    sessionContext = null,
    // event-wake (issue #143): this turn was injected by the wake supervisor,
    // not typed by anyone. Marks the stored message + the emitted
    // `user.prompt.submitted` so display surfaces can render "background work
    // settled — resumed automatically" instead of an empty user bubble.
    wake = false,
    // Provider seam (mirrors executeModelRound's own runProviderImpl param):
    // lets tests script model rounds without a live provider. Production
    // callers leave it undefined and the real runProvider is used.
    runProviderImpl = undefined,
    clientMessageId = null
  } = {}) {
    // Reject re-entrant turns. A single AgentSession instance is shared across
    // every WS connection to the same conversation (serve liveSessions cache),
    // and a dropped socket does NOT abort an in-flight turn. Without this guard
    // a second runTurn — a reconnect-resend, a double-submit, or a worker+viewer
    // both driving the session — would run CONCURRENTLY on the one instance:
    // both turns stream and emit assistant.message.delta onto the one shared
    // EventBus, the bridge forwards both, and the client concatenates the
    // interleaved copies (msg.content += delta), surfacing as tripled/garbled
    // text ("修修修正正正…") and the same tool firing repeatedly. Fail fast —
    // BEFORE touching turnAbortController / runningTurn below — so the in-flight
    // turn's state is untouched and the caller (bridge → client) can surface
    // "turn already in progress".
    if (this.runningTurn) {
      const error = new Error("A turn is already in progress for this session.");
      error.code = "TURN_IN_PROGRESS";
      throw error;
    }
    // A fresh turn always starts un-paused. `pausedForInput` is stamped when a
    // deferred UIR winds the PREVIOUS turn down; on a reused live session
    // (browser chat keeps ONE AgentSession across turns) a stale value would trip
    // the wind-down guard on the resume turn's first tool round and end it early.
    // Run-loop workers recreate the session from the snapshot each resume so they
    // never carried it, but clearing here is correct for every surface.
    this.pausedForInput = null;
    this.pausedForApproval = null;
    // Remember this turn's provider seam so a parked-approval continuation
    // (#continueParkedRounds) re-drives the SAME provider the turn started
    // with. Production callers never pass one (null → real runProvider); a
    // cold resume after a Pod restart also gets null, which is correct — the
    // rebuilt session talks to the configured provider.
    this.turnRunProviderImpl = runProviderImpl ?? null;
    if (!this.initialized) await this.initialize();
    this.activeToolPolicy = toolPolicy === "read-only" ? "read-only" : null;
    // Per-turn approval-mode override (same reset discipline as activeToolPolicy
    // above — cleared in the finally). Only accept the three known modes;
    // anything else falls back to settings.approvalMode (null → no override).
    this.activeApprovalMode =
      (approvalMode === "always-ask" || approvalMode === "auto-readonly" || approvalMode === "full-auto")
        ? approvalMode
        : null;
    if (typeof systemPromptAppend === "string" && systemPromptAppend.trim() && !this.systemPromptAppendApplied) {
      this.#applySystemPromptAppend(systemPromptAppend.trim());
    }
    // Sticky session-context tag (filter-only). Accept the first non-empty
    // {project?,ticket?} the caller threads through runTurn options and keep it
    // for the rest of the session so saveSessionState persists it (Phase 2).
    if (this.sessionContext == null && sessionContext && typeof sessionContext === "object") {
      const project = typeof sessionContext.project === "string" && sessionContext.project.trim()
        ? sessionContext.project.trim() : undefined;
      const ticket = typeof sessionContext.ticket === "string" && sessionContext.ticket.trim()
        ? sessionContext.ticket.trim() : undefined;
      if (project || ticket) {
        this.sessionContext = { ...(project ? { project } : {}), ...(ticket ? { ticket } : {}) };
      }
    }
    // Title from the VISIBLE prompt only — a leading <system-reminder> preamble
    // (task-completion retry / Phase-2 sidepanel hidden context) is runtime-only
    // and must not become the human-readable session title shown in the sidebar.
    // A wake turn is never a title: its body is entirely a <system-reminder>,
    // so `visible` is empty and the fallback would stamp the raw reminder onto
    // the session (it can legitimately be the first turn of a session that was
    // resumed cold for the sole purpose of collecting background work).
    if (!this.title && !wake) {
      const visible = stripSystemReminders(prompt).trim();
      this.title = (visible || prompt).slice(0, 80);
    }
    this.resetInterrupt();
    // Fresh per-turn controller. abort() flips this so providers that received
    // the signal can short-circuit their in-flight work mid-call.
    this.turnAbortController = new AbortController();
    this.runningTurn = true;
    this.turnIdleAborted = false;
    const watchdog = this.#startIdleWatchdog();
    try {
      const turnStartIndex = this.messages.length;
      // Per-turn file-mutation retry accounting (turn-orchestrator caps the
      // "you didn't write the file" nudge loop). Reset so a prior turn's count
      // never carries over on a reused live session.
      this.fileMutationRetry = { count: 0, lastSignature: null };
      const needsFileMutation = canWriteFiles(this) && requiresFileMutation(prompt);
      const userMessage = createMessage({
        role: "user",
        sessionId: this.sessionId,
        id: this.stableClientMessageIds && clientMessageId ? `host:${clientMessageId}` : undefined,
        content: [{ kind: "text", text: prompt }]
      });
      // event-wake (issue #143): mark the synthetic turn the wake supervisor
      // injects. The body is entirely a <system-reminder>, which every display
      // surface strips — so without a mark the message renders as an EMPTY user
      // bubble ("a message I never sent") and as a bodiless `## You` in
      // transcript.md. The mark is a plain top-level flag on the Message, the
      // same shape `compacted` uses on the compaction-summary message, so it
      // rides the snapshot and the transcript projection without a new concept.
      if (wake) userMessage.wake = true;
      this.messages.push(userMessage);
      const turnUserMessageId = userMessage.id;
      this.currentTurnMessageId = turnUserMessageId;
      if (this.hooksRunner) {
        const promptHookOutcome = await this.hooksRunner.runUserPromptSubmit({ messageId: turnUserMessageId, prompt, signal: this.turnAbortController?.signal }).catch(() => ({ blocked: false }));
        if (promptHookOutcome?.blocked) {
          this.messages.pop();
          this.events.emit(createEvent("turn.failed", {
            sessionId: this.sessionId,
            round: 0,
            messageId: turnUserMessageId,
            error: { message: `User prompt blocked by hook (exit ${promptHookOutcome.exitCode})`, code: "hook_blocked" }
          }));
          // The enclosing finally clears runningTurn / the watchdog — the old
          // pre-refactor early return leaked both and wedged the session.
          return { error: { message: "User prompt blocked by hook", code: "hook_blocked" } };
        }
        if (promptHookOutcome?.additionalContext) userMessage.content.push({ kind: "text",
          text: `\n\n<system-reminder>\n${promptHookOutcome.additionalContext}\n</system-reminder>` });
      }
      this.events.emit(createEvent("user.prompt.submitted", {
        sessionId: this.sessionId,
        messageId: turnUserMessageId,
        ...(clientMessageId ? { clientMessageId } : {}),
        content: userMessage.content,
        ...(wake ? { wake: true } : {})
      }));
      await this.save();

      return await this.#runRounds({
        turnUserMessageId,
        maxToolRounds,
        needsFileMutation,
        turnStartIndex,
        runProviderImpl,
        newTurn: true
      });
    } finally {
      watchdog.clear();
      this.runningTurn = false;
      this.activeToolPolicy = null;
      this.activeApprovalMode = null;
      // event-wake: settles held while this turn ran are now free to wake the
      // session. Deliberately not a new session event — the supervisor is a
      // plain collaborator, so the event catalog (and its isomorphism test)
      // stays untouched.
      this.wakeSupervisor?.notifyTurnSettled();
      // Same reasoning for the metrics line: cumulative, written at turn end
      // (and only when something changed), so a killed process still leaves the
      // truth up to its last completed turn and the event catalog is untouched.
    }
  }

  /**
   * Idle watchdog. A turn that emits NO agent event for a stretch is stalled:
   * e.g. an upstream that keeps the HTTP stream alive with keep-alive comments
   * (so llm-fetch's inter-chunk bodyTimeout never trips) yet never produces a
   * token, or a hung tool. Real progress — reasoning/message deltas, tool and
   * activity events — bumps `lastProgress`, so a healthy turn (even a long
   * agentic one with many tool rounds) never fires this; only a truly idle one
   * does. On fire we abort the turn so it surfaces as turn.failed (retryable)
   * instead of hanging "model waiting" forever.
   *
   * ADR 0037 D2: there is no pause-on-pending branch any more — user waits are
   * terminal (UIRs and tool approvals both wind the turn down), so a turn is
   * never legitimately silent waiting on a human. Only real work is measured.
   *
   * Default 180s: a reasoning model's keepalive frames bump this (openai-codex
   * forwards them as activity.tick heartbeats). Kept >= llm-fetch's 120s body
   * timeout so a genuine stream stall surfaces there first with clearer
   * semantics. Tunable via PLEIAD_AGENT_TURN_IDLE_TIMEOUT_MS; 0 disables.
   * Returns `{ clear }` — the caller owns the lifecycle (runTurn / parked
   * continuation both use it).
   */
  #startIdleWatchdog() {
    const rawIdle = Number(this.settings.tools?.turnIdleTimeoutMs ?? process.env.PLEIAD_AGENT_TURN_IDLE_TIMEOUT_MS);
    const idleMs = Number.isFinite(rawIdle) && rawIdle >= 0 ? rawIdle : 180_000;
    let lastProgress = Date.now();
    const bumpProgress = () => { lastProgress = Date.now(); };
    let idleTimer = null;
    if (idleMs > 0) {
      this.events.on("*", bumpProgress);
      idleTimer = setInterval(() => {
        if (Date.now() - lastProgress > idleMs) {
          // Abort WITH a typed reason so the catch path can render a clear
          // message ("model went silent") instead of the raw DOMException
          // "This operation was aborted", and can distinguish this from a user
          // Stop. signal.reason carries it through to the provider's fetch abort.
          this.turnIdleAborted = true;
          try { this.turnAbortController?.abort({ name: "IdleWatchdogAbort", idleMs }); }
          catch { /* ignore double-abort */ }
        }
      }, Math.max(1000, Math.floor(idleMs / 4)));
      if (typeof idleTimer.unref === "function") idleTimer.unref();
    }
    return {
      clear: () => {
        if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
        try { this.events.off("*", bumpProgress); } catch { /* ignore */ }
      }
    };
  }

  /**
   * The model-round loop shared by runTurn and the parked-approval
   * continuation (#continueParkedRounds). The CALLER owns the turn lifecycle
   * (runningTurn flag, abort controller, idle watchdog, per-turn knob reset);
   * this drives rounds until the turn completes, pauses (deferred UIR /
   * parked approval), fails, or exceeds maxToolRounds.
   */
  async #runRounds({
    turnUserMessageId,
    maxToolRounds,
    needsFileMutation,
    turnStartIndex,
    runProviderImpl = undefined,
    newTurn = false
  }) {
    let lastRound = 0;
    try {
      // With prompt caching, compaction waits until the cache has expired: the
      // history is about to be written again anyway, so shorten it first. Not
      // while approvals are parked, whose placeholders must survive verbatim.
      if (newTurn && this.parkedApprovals.size === 0
        && reusesPromptCache(this.#activeProvider()) && this.#promptCacheExpired()
        && await this.maybeAutoCompact({ runProviderImpl, round: 0, signal: this.turnAbortController?.signal })) {
        turnStartIndex = this.messages.findIndex((message) => message.id === turnUserMessageId);
      }
      for (let round = 0; isToolRoundAllowed(round, maxToolRounds); round += 1) {
        lastRound = round;
        if (this.interruptRequested) {
          // Same wording as the mid-stream / mid-tool interrupt paths
          // (describeTurnAbort) — a Stop must not read differently just
          // because of WHEN it landed.
          // Save, THEN announce (#163 — see the turn.completed path below).
          this.resetInterrupt();
          await this.save({ force: true });
          this.#dropPendingSteer("interrupted");
          this.events.emit(createEvent("turn.failed", {
            sessionId: this.sessionId,
            round,
            messageId: turnUserMessageId,
            error: { message: USER_INTERRUPT_MESSAGE, code: USER_INTERRUPT_CODE }
          }));
          return { error: { message: USER_INTERRUPT_MESSAGE, code: USER_INTERRUPT_CODE } };
        }
        // The round boundary: everything the previous round's tools produced is
        // in the transcript, nothing is in flight. Messages the user typed while
        // that round ran go in HERE, so the model reads them as part of this
        // turn. (Round 0 drains too — a steer parked by a paused turn's
        // continuation, or one that raced the very first model call, must not
        // wait for a tool round that may never happen.)
        await this.#drainPendingSteer();
        const response = await executeModelRound({
          session: this,
          round,
          turnMessageId: turnUserMessageId,
          signal: this.turnAbortController?.signal,
          ...(runProviderImpl ? { runProviderImpl } : {}),
          recoverOverflow: async () => {
            // Compaction moves messages, so what this turn already did has to
            // be read before it and the turn's position found again after it.
            if (hasMutationToolResult(this.messages, turnStartIndex)) needsFileMutation = false;
            const recovered = await this.#compactForOverflow({ runProviderImpl, round, keepMessageId: turnUserMessageId });
            const index = this.messages.findIndex((message) => message.id === turnUserMessageId);
            turnStartIndex = index >= 0 ? index : Math.min(turnStartIndex, this.messages.length);
            return recovered;
          }
        });

        if (!hasToolCalls(response)) {
          const outcome = await handleModelResponseWithoutTools({
            session: this,
            response,
            needsFileMutation,
            turnStartIndex,
            round
          });
          if (outcome.action === "continue") continue;
          // The file-mutation retry loop gave up (cap reached or the same tool
          // kept failing identically). Surface a user-visible failure and end
          // the turn through the normal return path so the caller's finally
          // clears runningTurn — otherwise the wedged turn blocks every new
          // message.
          if (outcome.action === "stop") {
            await this.save({ force: true });
            this.#dropPendingSteer("turn_failed");
            this.events.emit(createEvent("turn.failed", {
              sessionId: this.sessionId,
              round,
              messageId: turnUserMessageId,
              error: outcome.response?.error ?? { message: "Turn stopped", code: "stopped" }
            }));
            return outcome.response;
          }
          // The model answered without calling a tool, so there is no tool
          // round to carry a parked steer — but the user typed it DURING this
          // turn and expects an answer in it. Take one more round: the loop top
          // folds the message in and the model replies to it here. Bounded by
          // the same maxToolRounds as any other round (and by the interrupt
          // check at the loop top), so this cannot spin.
          if (this.pendingSteer.length > 0 && isToolRoundAllowed(round + 1, maxToolRounds)) continue;
          await this.maybeAutoCompact({ runProviderImpl, round });
          let planApplyParked = false;
          if (this.planMode?.isActive() && this.planMode.hasPending()) {
            try {
              await this.planMode.promptApply({
                approvalRequester: this.approvalRequester,
                executeImpl: async (entry) => this.executeSingleToolCall({
                  id: entry.entryId,
                  name: entry.name,
                  args: entry.args
                })
              });
            } catch (error) {
              // ADR 0037 D1: the plan-apply gate parked (kind "plan_apply").
              // The queue stays intact; resolveParkedApproval applies or
              // discards it when the user decides. Fall through to the normal
              // turn end — the approval card is already on its way.
              if (!(error instanceof ApprovalParkSignal)) throw error;
              planApplyParked = true;
            }
          }
          // Save, THEN announce (#163). A host acts on `turn.completed` at once
          // — reads snapshot.json, sends the next runTurn — so the snapshot must
          // already hold the answer, and nothing awaitable may sit between the
          // emit and the caller's finally that clears runningTurn (only
          // microtasks run in between, so no command arriving over the wire can
          // still find this turn "running").
          await this.save({ force: true });
          // runningTurn is still true during that save, so a `steer` can be
          // parked (and acked) right here. Nothing after this point reads
          // pendingSteer, so fold it in with one more round like the check
          // above does — the user typed it before this turn said it was done.
          // Not after a parked plan_apply: re-entering would park a second
          // approval for the same plan.
          if (this.pendingSteer.length > 0 && !planApplyParked && isToolRoundAllowed(round + 1, maxToolRounds)) continue;
          // Otherwise the turn ends with the message unread (the extra round was
          // refused by the round budget, or the turn is folded on a plan_apply
          // approval): say so, never strand it.
          this.#dropPendingSteer(planApplyParked ? "turn_completed" : "tool_loop_exceeded");
          this.events.emit(createEvent("turn.completed", {
            sessionId: this.sessionId,
            round,
            exitCode: 0,
            messageId: turnUserMessageId
          }));
          return outcome.response;
        }

        await executeToolsRound({
          session: this,
          round,
          toolCalls: response.toolCalls,
          messageId: response.messageId,
          response,
          signal: this.turnAbortController?.signal
        });

        // End the turn after a deferred request so the user can answer.
        if (this.pausedForInput) {
          await this.maybeAutoCompact({ runProviderImpl, round });
          // pendingSteer is deliberately NOT dropped on either wind-down: the
          // turn is paused, not dead, and the round that resumes it (a new
          // runTurn for a hearing, #continueParkedRounds for an approval) folds
          // the message in at its first boundary — including one parked while
          // the save below is in flight.
          // Save, THEN announce (#163 — see the turn.completed path above).
          await this.save({ force: true });
          this.events.emit(createEvent("turn.completed", {
            sessionId: this.sessionId,
            round,
            exitCode: 0,
            messageId: turnUserMessageId
          }));
          return { paused: true, pausedForInput: this.pausedForInput };
        }

        // Parked-approval wind-down (ADR 0037 D1): one or more of this round's
        // tools hit an "ask" verdict — their pending entries are checkpointed
        // in parkedApprovals (snapshot-persisted by the save below) and their
        // tool results are "parked" placeholders. Fold the turn NOW; the
        // user's decision re-drives the tool and continues these rounds
        // (resolveParkedApproval → #continueParkedRounds). Deliberately NO
        // auto-compaction here: the placeholder tool_result must survive
        // verbatim for the in-place replacement on resume.
        if (Array.isArray(this.pausedForApproval) && this.pausedForApproval.length > 0) {
          // Save, THEN announce (#163 — see the turn.completed path above).
          await this.save({ force: true });
          this.events.emit(createEvent("turn.completed", {
            sessionId: this.sessionId,
            round,
            exitCode: 0,
            messageId: turnUserMessageId
          }));
          return { paused: true, pausedForApproval: this.pausedForApproval.slice() };
        }
      }

      await this.save({ force: true });
      this.#dropPendingSteer("tool_loop_exceeded");
      this.events.emit(createEvent("turn.failed", {
        sessionId: this.sessionId,
        round: lastRound,
        messageId: turnUserMessageId,
        error: { message: `Tool loop exceeded maxToolRounds (${maxToolRounds})`, code: "tool_loop_exceeded" }
      }));
      return createToolLoopExceededResponse(maxToolRounds);
    } catch (error) {
      // Map a turn-idle watchdog abort to a clear, retryable message instead of
      // the raw DOMException "This operation was aborted" (shared with the
      // orchestrator's turn.failed mapping). Distinct from a user Stop
      // (interruptRequested path → "Turn interrupted by user").
      const mapped = describeTurnAbort(this, error);
      // best-effort: don't mask the original error if save() also throws.
      // Save, THEN announce (#163 — see the turn.completed path above). When
      // the orchestrator already emitted turn.failed (turnFailedEmitted) that
      // ordering is out of our hands, but the steer drop still comes after the
      // save so nothing parked during it is stranded.
      try { await this.save({ force: true }); } catch { /* swallow */ }
      this.#dropPendingSteer(mapped.userAbort ? "interrupted" : "turn_failed");
      if (error?.turnFailedEmitted !== true) {
        this.events.emit(createEvent("turn.failed", {
          sessionId: this.sessionId,
          round: lastRound,
          messageId: turnUserMessageId,
          error: { message: mapped.message, code: mapped.code }
        }));
      }
      // A user Stop that landed MID-round (in the provider stream or a tool)
      // must settle exactly like one that landed between rounds: the same
      // `{ error }` return, not a thrown DOMException. Without this the caller
      // saw "This operation was aborted" for one Ctrl+C and a clean
      // "Interrupted by user" for another, purely by timing.
      if (mapped.userAbort) {
        this.resetInterrupt();
        return { error: { message: USER_INTERRUPT_MESSAGE, code: USER_INTERRUPT_CODE } };
      }
      if (mapped.idleAbort) {
        // Surface the mapped message to callers too, so no path leaks the raw
        // DOMException. turnFailedEmitted prevents an upstream re-emit.
        const mappedErr = new Error(mapped.message);
        mappedErr.code = "idle_timeout";
        mappedErr.turnFailedEmitted = true;
        throw mappedErr;
      }
      throw error;
    }
  }

  /**
   * Fold a caller-supplied directive into the session's system message,
   * once. Used by the setup wizard to install its persona/output contract
   * as a true system-level instruction (the global agent has no per-session
   * system-prompt knob, but runTurn options reach here).
   */
  #applySystemPromptAppend(text) {
    const sys = this.messages.find((m) => m.role === "system");
    if (!sys || !Array.isArray(sys.content)) return;
    const textPart = sys.content.find((c) => c.kind === "text");
    if (!textPart) return;
    // The applied flag lives only in memory — a session restored in a fresh
    // process (Pod restart, ADR 0020 resume) starts with it false while the
    // snapshot's system message already carries the directive. Re-detect from
    // the persisted text so recurring callers (e.g. Slack inbound, which sends
    // the same append every turn) don't stack duplicate blocks.
    if (!textPart.text.includes(`## Caller Directive (highest priority)\n${text}`)) {
      textPart.text += `\n\n## Caller Directive (highest priority)\n${text}\n`;
    }
    this.systemPromptAppendApplied = true;
  }

  /**
   * The provider rejected the request as too large. Compact now, whatever the
   * auto-compaction settings say, and also cap what compaction keeps verbatim.
   * Returns false when nothing could be made smaller.
   */
  async #compactForOverflow({ runProviderImpl, round, keepMessageId }) {
    const before = this.messages;
    const signal = this.turnAbortController?.signal;
    console.warn(`[compact] request exceeded the model's context window; compacting (session: ${this.sessionId})`);
    try {
      await this.compact({ runProviderImpl, round, signal, shrink: true, keepMessageId });
    } catch (error) {
      if (signal?.aborted) throw error;
      console.warn(`[compact] recovery failed: ${error?.message ?? error}`);
      return false;
    }
    return this.messages !== before;
  }

  async compact(options = {}) {
    // getCompactConfig applies defaults and migrates the legacy
    // "drop-tool-results" strategy to summarize-context + dropToolResults.
    const { signal } = options;
    signal?.throwIfAborted();
    const config = getCompactConfig(this.settings);
    const beforeMessages = this.messages.slice();
    const strategy = options.strategy ?? config.strategy;
    const keepLastMessages = options.keepLastMessages ?? config.keepLastMessages;
    const dropToolResults = options.dropToolResults ?? config.dropToolResults ?? false;
    // Tell the TUI a compaction run has begun so it can show a live spinner
    // row (tools-style) instead of looking idle while the summary request is in
    // flight. `compact.applied` closes that row whether it compacted or not.
    this.events.emit(createEvent("compact.started", {
      sessionId: this.sessionId,
      strategy,
      keepLastMessages
    }));
    const raw = beforeMessages.map(messageToRawShape);
    let result;
    if (strategy === "llm-summary") {
      const fallback = options.fallbackStrategy ?? config.fallbackStrategy ?? "summarize-context";
      // Explicit commands without a host provider use the configured provider.
      const runProviderImpl = options.runProviderImpl ?? this.settings?.runProviderImpl ?? this.runProviderImpl ?? runProvider;
      result = await compactMessagesLlm({
        messages: raw,
        keepLastMessages,
        runProviderImpl: args => runProviderImpl({ ...args, signal: signal ?? args.signal }),
        settings: this.settings,
        cwd: this.cwd,
        dropToolResults,
        fallbackStrategy: fallback
      });
      emitUsageRecorded({ session: this, response: result, round: options.round ?? 0, source: "compact" });
    } else {
      result = compactMessages({
        messages: raw,
        strategy,
        keepLastMessages,
        dropToolResults
      });
    }
    signal?.throwIfAborted();
    let nextMessages = result.compacted
      ? mergeCompactedMessages({ before: beforeMessages, result, sessionId: this.sessionId })
      : beforeMessages;
    if (options.shrink) {
      nextMessages = shrinkMessages(keepMessage(nextMessages, beforeMessages, options.keepMessageId));
    }
    if (nextMessages === beforeMessages) {
      // Nothing met the compaction bar — still close the "compacting" row so
      // the TUI does not spin forever. `compacted:false` lets consumers tell
      // a no-op apart from a real compaction.
      this.events.emit(createEvent("compact.applied", {
        sessionId: this.sessionId,
        strategy,
        removedMessageIds: [],
        compacted: false
      }));
      return result;
    }
    let archivedSnapshotId = null;
    if (this.eventLog && this.settings.session?.enabled !== false) {
      const archived = await writeArchivedSnapshot({
        sessionId: this.sessionId,
        name: `pre-compact-${this.eventCount}`,
        snapshot: { eventCount: this.eventCount, messages: beforeMessages },
        encryptionKey: this.encryptionKey
      });
      archivedSnapshotId = archived.snapshot.snapshotId;
    }
    signal?.throwIfAborted();
    this.messages = nextMessages;
    const afterIds = new Set(this.messages.map((message) => message?.id).filter(Boolean));
    const removedMessageIds = beforeMessages
      .map((message) => message?.id)
      .filter((id) => Boolean(id) && !afterIds.has(id));
    // A shrink-only recovery mints no summary; an older one is not this run's.
    const summaryMessage = result.compacted
      ? this.messages.find((message) => message?.role === "system" && message?.compacted === true)
      : undefined;
    // Persist fallback provenance on the summary message itself so the resumed
    // transcript (projected from messages, not from the live event stream) can
    // label it the same way the live notification does. See
    // projections/transcript.mjs (compact-summary) and preservedExtras().
    if (summaryMessage && result.llmFallback === true) {
      summaryMessage.llmFallback = true;
      if (result.fallbackStrategy) summaryMessage.fallbackStrategy = result.fallbackStrategy;
      if (result.fallbackReason) summaryMessage.fallbackReason = result.fallbackReason;
    }
    if (result.llmFallback === true) {
      console.warn(
        `[compact] llm-summary fell back to ${result.fallbackStrategy ?? "summarize-context"} `
        + `(reason: ${result.fallbackReason ?? "unknown"}, session: ${this.sessionId})`
      );
    }
    this.events.emit(createEvent("compact.applied", {
      sessionId: this.sessionId,
      strategy: result.strategy,
      removedMessageIds,
      removedMessages: result.removedMessages,
      snapshotId: archivedSnapshotId ?? undefined,
      summaryMessageId: summaryMessage?.id,
      // 方針A: the actual summary text so the chat panel can show it inline.
      // result.summary is the plain string (the merged Message stores content
      // as a block array, so read it from the result instead).
      summary: typeof result.summary === "string" && result.summary.length > 0 ? result.summary : undefined,
      llmFallback: result.llmFallback === true ? true : undefined,
      fallbackStrategy: result.llmFallback === true ? result.fallbackStrategy : undefined,
      fallbackReason: result.llmFallback === true ? result.fallbackReason : undefined
    }));
    await this.save({ force: true });
    return result;
  }

  compactStatus() {
    const raw = this.messages.map(messageToRawShape);
    return getCompactStatus({ messages: raw, settings: this.settings });
  }

  async maybeAutoCompact(options) {
    const raw = this.messages.map(messageToRawShape);
    if (!shouldAutoCompact({ messages: raw, settings: this.settings })) return null;
    // Rewriting a cached history costs more than resending it, so while the
    // cache is alive only a very large one is compacted.
    if (reusesPromptCache(this.#activeProvider()) && !this.#promptCacheExpired()
      && this.#lastPromptTokens() <= getCompactConfig(this.settings).cachedContextTokens) return null;
    return this.compact(options);
  }

  #activeProvider() {
    return this.settings.providers?.[this.settings.defaultProvider];
  }

  /**
   * Whether the last answer is older than the cached prefix lives. An answer
   * without a time was restored from an earlier process.
   */
  #promptCacheExpired() {
    const last = this.messages.findLast((message) => message?.role === "assistant");
    return Boolean(last) && !(Date.now() - Date.parse(last.createdAt) <= PROMPT_CACHE_TTL_MS);
  }

  /** Size of the last model request, as the provider counted it. */
  #lastPromptTokens() {
    const usage = this.usageTracker?.raw().findLast((event) => !event.source);
    if (!usage) return 0;
    // Anthropic reports cached tokens apart; the OpenAI family includes them.
    const apart = this.#activeProvider()?.type?.startsWith("anthropic")
      ? (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
      : 0;
    return (usage.inputTokens ?? 0) + apart;
  }

  save(options = {}) {
    // Queue mutations and model turns both save. Serialize them so an older
    // write cannot truncate or overwrite a newer queue/transcript snapshot.
    const write = this.saveChain.catch(() => {}).then(() => this.#saveSnapshot(options));
    this.saveChain = write;
    return write;
  }

  async #saveSnapshot({ force = false } = {}) {
    if (this.settings.session?.enabled === false) return;
    await this.flushEventLog();
    if (!this.snapshotThrottle.shouldWrite({ eventCount: this.eventCount, force })) return;
    await saveSessionState({
      sessionId: this.sessionId,
      state: {
        sessionId: this.sessionId,
        title: this.title,
        cwd: this.cwd,
        provider: this.settings.defaultProvider,
        model: resolveActiveModel(this.settings),
        updatedAt: new Date().toISOString(),
        eventCount: this.eventCount,
        messages: this.messages,
        historyBase: this.historyBase,
        pendingPrompts: this.promptQueue.items,
        todos: this.todoStore.todos,
        planMode: { active: this.planMode.active, queue: this.planMode.queue },
        usageEvents: typeof this.usageTracker?.raw === "function" ? this.usageTracker.raw() : [],
        loadedTools: this.loadedTools,
        alwaysAllow: [...this.approvalCoordinator.alwaysAllow],
        // ADR 0037 D4: this session's delegated jobs (background run_shell /
        // spawn_agent), so a Pod restart can rehydrate them (see initialize).
        delegatedJobs: safeDehydrateJobs(this.sessionId),
        // ADR 0037 D1: parked tool approvals — the checkpoint that lets a
        // decision made after a reload / deploy / Pod restart still re-drive
        // the folded turn (resolveParkedApproval).
        parkedApprovals: [...this.parkedApprovals.values()],
        origin: this.origin,
        // Filter-only context tag (Phase 2). Only emit when explicitly set so
        // saveSessionState keeps its sticky/derive fallback for everything else.
        ...(this.sessionContext ? { sessionContext: this.sessionContext } : {}),
      },
      encryptionKey: this.encryptionKey
    });
    this.snapshotThrottle.recordWrite({ eventCount: this.eventCount });
  }

}

/**
 * ADR 0037 D4: dehydrate the shared registry's jobs for one session, never
 * letting a registry hiccup break the snapshot write (save() is on the turn's
 * critical path). Returns [] on any failure.
 */
function safeDehydrateJobs(sessionId) {
  try {
    return getSharedJobRegistry().dehydrateJobs({ sessionId });
  } catch {
    return [];
  }
}

async function loadAndAnnounceMemory(session) {
  try {
    const { retrieveRelevantMemory } = await import("../memory/retriever.mjs");
    const homeDir = session.settings?.memory?.homeDir;
    const snapshot = await retrieveRelevantMemory({
      homeDir,
      cwd: session.cwd,
      signals: []
    });
    if (snapshot) {
      session.events.emit(createEvent("memory.loaded", {
        sessionId: session.sessionId,
        count: snapshot.selected?.length ?? 0,
        types: snapshot.types ?? { user: 0, feedback: 0, project: 0, reference: 0 }
      }));
    }
    return snapshot;
  } catch {
    return null;
  }
}

async function runAgentFromSession({ settings, prompt, cwd, depth, onEvent, signal }) {
  // Child agents are programmatic spawns (spawn_agent), not user-created chats —
  // tag them origin="worker" so listSessions keeps them out of the /ai sidebar
  // (which allowlists origin user/slack). Without this they default to
  // origin=null = "user" and surface as phantom history entries.
  // wake:false — a child agent session is a one-shot delegation whose only
  // consumer is the parent awaiting its yield. There is no surface a wake turn
  // could be delivered to, and subscribing one supervisor per spawned child
  // would leak a listener (plus the whole child session) into the process-wide
  // job registry.
  const session = await new AgentSession({ settings, cwd, depth, origin: "worker", wake: false }).initialize();
  const captured = { text: "" };
  session.events.on("assistant.message.completed", (event) => {
    if (Array.isArray(event.content)) {
      const text = event.content
        .filter((block) => block?.kind === "text" && typeof block.text === "string")
        .map((block) => block.text)
        .join("");
      if (text) captured.text = text;
    }
  });
  // ADR 0029 P3: forward the inline child's own progress as best-effort,
  // throttled events so the delegated-job driver can stream them. Absent
  // onEvent → no subscription, byte-identical to before.
  if (typeof onEvent === "function") {
    let lastForwardAt = 0;
    const PROGRESS_THROTTLE_MS = 2000;
    const forward = (type) => (event) => {
      const now = Date.now();
      if (now - lastForwardAt < PROGRESS_THROTTLE_MS) return;
      lastForwardAt = now;
      try { onEvent({ source: "inline", type, detail: event?.detail ?? event?.label }); } catch { /* best-effort */ }
    };
    session.events.on("activity.started", forward("activity.started"));
    session.events.on("assistant.message.completed", forward("assistant.message.completed"));
  }
  // kill() on the registry handle aborts via this signal → cancel the child turn.
  // Remove the listener once the turn settles so the (registry-retained, ~30min
  // TTL) AbortController doesn't keep the finished child session alive via the
  // closed-over `session` — restores immediate GC, mirroring the fork cleanup.
  let onAbort = null;
  if (signal) {
    onAbort = () => { try { session.abort(); } catch { /* ignore */ } };
    if (signal.aborted) onAbort();
    else signal.addEventListener?.("abort", onAbort, { once: true });
  }
  try {
    await session.runTurn(prompt);
    return { sessionId: session.sessionId, text: captured.text, exitCode: 0 };
  } finally {
    if (signal && onAbort) signal.removeEventListener?.("abort", onAbort);
  }
}


/**
 * ADR 0037 D1 — the session's parking approval requester.
 *
 * Rule verdicts (deny / allow) resolve synchronously via
 * ApprovalCoordinator.evaluate — identical outcomes to the old blocking
 * requester. An "ask" verdict no longer waits on an in-memory Promise:
 *
 *   - DURING a turn it PARKS the tool call — registers a checkpointed entry
 *     on session.parkedApprovals (snapshot-persisted), stamps
 *     pausedForApproval so runTurn folds the turn after the round, emits
 *     approval.requested for the surfaces, and throws ApprovalParkSignal
 *     (executeSingleToolCall settles the call as a parked placeholder).
 *     The user's decision later re-drives the tool + remaining rounds
 *     (resolveParkedApproval), surviving reload / deploy / Pod restart.
 *
 *   - OUTSIDE a turn (TUI shell pre-gates, ad-hoc callers) it keeps the
 *     legacy blocking coordinator round-trip: the asking process is itself
 *     the surface that answers, so nothing durable is needed.
 */
function createParkingApprovalRequester({ session }) {
  return async (args) => {
    // Precedence: an explicit per-call approvalMode wins; else the session's
    // per-turn override (activeApprovalMode); else settings.approvalMode.
    const mode = args.approvalMode ?? session.activeApprovalMode ?? session.settings?.approvalMode;
    const coordinator = session.approvalCoordinator;
    if (!coordinator) {
      // No coordinator wired (bare test session): pure permissions evaluation.
      return requestApproval({ ...args, approvalMode: mode, permissions: args.permissions ?? session.settings?.permissions });
    }
    const verdict = coordinator.evaluate({
      kind: args.kind,
      summary: args.summary ?? "",
      mutation: args.mutation === true,
      approvalMode: mode
    });
    if (verdict === "allow") return true;
    if (verdict === "deny") return false;
    if (!session.runningTurn) {
      const decision = await coordinator.request({
        ...args,
        approvalMode: mode,
        sessionId: args.sessionId ?? session.sessionId
      });
      return decision === "allow" || decision === "always-allow";
    }
    const requestId = randomUUID();
    session.parkedApprovals.set(requestId, {
      requestId,
      kind: args.kind,
      summary: args.summary ?? "",
      payload: args.payload ?? undefined,
      turnMessageId: session.currentTurnMessageId ?? null,
      createdAt: new Date().toISOString()
    });
    session.pausedForApproval = [...(session.pausedForApproval ?? []), requestId];
    session.events.emit(createEvent("approval.requested", {
      sessionId: session.sessionId,
      requestId,
      kind: args.kind,
      summary: args.summary ?? "",
      payload: args.payload ?? undefined
    }));
    throw new ApprovalParkSignal(requestId, { kind: args.kind, summary: args.summary });
  };
}

function normalizeIncomingMessages(messages, sessionId) {
  if (!Array.isArray(messages)) return [];
  return messages.map((message) => {
    if (isAlreadyMessage(message)) return message;
    return convertLegacyToMessage(message, sessionId);
  });
}

function isAlreadyMessage(message) {
  return Boolean(
    message
    && typeof message === "object"
    && typeof message.id === "string"
    && Array.isArray(message.content)
  );
}

function convertLegacyToMessage(legacy, sessionId) {
  if (!legacy || typeof legacy !== "object") {
    return createMessage({ role: "user", sessionId, content: [] });
  }
  const role = legacy.role ?? "user";
  const meta = {};
  if (legacy.compacted) {
    meta.compacted = true;
    if (legacy.compactedAt) meta.compactedAt = legacy.compactedAt;
    if (legacy.compactStrategy) meta.compactStrategy = legacy.compactStrategy;
    if (legacy.originalMessageCount) meta.originalMessageCount = legacy.originalMessageCount;
  }
  const base = {
    role,
    sessionId,
    content: legacyContentToBlocks(legacy)
  };
  if (legacy.tool_call_id) base.toolCallId = legacy.tool_call_id;
  if (Object.keys(meta).length > 0) base.meta = meta;
  const message = createMessage(base);
  if (legacy.compacted) message.compacted = legacy.compacted;
  if (legacy.compactedAt) message.compactedAt = legacy.compactedAt;
  if (legacy.compactStrategy) message.compactStrategy = legacy.compactStrategy;
  if (legacy.originalMessageCount != null) message.originalMessageCount = legacy.originalMessageCount;
  if (legacy.wake) message.wake = true;
  if (legacy.llmFallback) message.llmFallback = true;
  if (legacy.fallbackStrategy) message.fallbackStrategy = legacy.fallbackStrategy;
  if (legacy.fallbackReason) message.fallbackReason = legacy.fallbackReason;
  return message;
}

function legacyContentToBlocks(legacy) {
  if (Array.isArray(legacy.content)) {
    if (legacy.content.every(isContentBlock)) return legacy.content;
    return legacy.content.map((part) => {
      if (isContentBlock(part)) return part;
      if (typeof part === "string") return { kind: "text", text: part };
      if (typeof part?.text === "string") return { kind: "text", text: part.text };
      return { kind: "text", text: JSON.stringify(part) };
    });
  }
  if (typeof legacy.content === "string") {
    return [{ kind: "text", text: legacy.content }];
  }
  if (legacy.content == null && Array.isArray(legacy.tool_calls)) {
    return legacy.tool_calls.map((toolCall) => ({
      kind: "tool_use",
      toolCallId: toolCall.id,
      name: toolCall.function?.name ?? toolCall.name,
      args: parseToolCallArgs(toolCall)
    }));
  }
  return [];
}

function isContentBlock(value) {
  return Boolean(value && typeof value === "object" && typeof value.kind === "string");
}

function parseToolCallArgs(toolCall) {
  const raw = toolCall.function?.arguments ?? toolCall.args;
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string") return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function messageToRawShape(message) {
  if (!message || typeof message !== "object") return message;
  const role = message.role;
  if (typeof message.content === "string") return cloneRawMessage(message);
  if (Array.isArray(message.content)) {
    if (role === "tool") {
      const block = message.content.find((entry) => entry?.kind === "tool_result");
      const payload = block
        ? (block.ok === false ? { error: block.result?.error ?? block.result } : block.result)
        : null;
      return {
        role: "tool",
        tool_call_id: message.toolCallId ?? block?.toolCallId,
        content: JSON.stringify(payload ?? null)
      };
    }
    if (role === "assistant") {
      const toolUses = message.content.filter((block) => block?.kind === "tool_use");
      if (toolUses.length > 0) {
        return {
          role: "assistant",
          content: null,
          tool_calls: toolUses.map((block) => ({
            id: block.toolCallId,
            type: "function",
            function: {
              name: block.name,
              arguments: JSON.stringify(block.args ?? {})
            }
          }))
        };
      }
      return {
        role: "assistant",
        content: messageContentToText(message)
      };
    }
    return {
      role,
      content: messageContentToText(message),
      ...preservedExtras(message)
    };
  }
  return cloneRawMessage(message);
}

function cloneRawMessage(message) {
  const clone = { ...message };
  delete clone.id;
  delete clone.sessionId;
  delete clone.toolCallId;
  delete clone.meta;
  return clone;
}

function preservedExtras(message) {
  const extras = {};
  if (message.compacted) extras.compacted = message.compacted;
  if (message.compactedAt) extras.compactedAt = message.compactedAt;
  if (message.compactStrategy) extras.compactStrategy = message.compactStrategy;
  if (message.originalMessageCount != null) extras.originalMessageCount = message.originalMessageCount;
  // event-wake: keep the "this turn was injected, not typed" mark across a
  // raw-shape round trip (compaction) so the transcript projection still
  // renders it as an automatic-resume notice afterwards.
  if (message.wake) extras.wake = true;
  if (message.llmFallback) extras.llmFallback = true;
  if (message.fallbackStrategy) extras.fallbackStrategy = message.fallbackStrategy;
  if (message.fallbackReason) extras.fallbackReason = message.fallbackReason;
  return extras;
}

function rawShapeToMessage(raw, sessionId) {
  if (raw && typeof raw === "object" && typeof raw.id === "string" && Array.isArray(raw.content)) {
    return raw;
  }
  return convertLegacyToMessage(raw, sessionId);
}

function describeToolForPlan(toolCall) {
  const args = toolCall?.args ?? {};
  if (toolCall.name === "write_file" || toolCall.name === "Edit" || toolCall.name === "edit") {
    return args.filePath ?? "";
  }
  if (toolCall.name === "apply_patch") {
    const patch = typeof args.patch === "string" ? args.patch : "";
    const firstFile = patch.match(/^\+{3} [ab]\/(.+)$/m)?.[1];
    return firstFile ?? "patch";
  }
  if (toolCall.name === "run_shell") {
    return typeof args.command === "string" ? args.command.slice(0, 80) : "";
  }
  if (toolCall.name === "shell_job") {
    return `${args.action ?? "?"} ${typeof args.shellId === "string" ? args.shellId : ""}`.trim();
  }
  if (toolCall.name === "spawn_agent") {
    return typeof args.task === "string" ? args.task.slice(0, 80) : "";
  }
  return toolCall.name;
}

/**
 * Mid-turn compaction can sweep up the request being answered. Put it back
 * after the summary, so the model still reads it verbatim and the host can
 * still resume the turn by its id.
 */
function keepMessage(messages, before, id) {
  const kept = id ? before.find((message) => message?.id === id) : null;
  if (!kept || messages.includes(kept)) return messages;
  let index = 0;
  while (index < messages.length && messages[index]?.role === "system") index += 1;
  return [...messages.slice(0, index), kept, ...messages.slice(index)];
}

/**
 * Re-attach original Message objects (with stable IDs) to the positions that
 * were untouched by `compactMessages`, and only mint a fresh Message for the
 * new summary entry.
 */
function mergeCompactedMessages({ before, result, sessionId }) {
  const firstSystemCount = before[0]?.role === "system" ? 1 : 0;
  const head = before.slice(0, firstSystemCount);
  const keepLast = Math.max(1, Number(result.keepLastMessages) || 1);
  // Must match compactor.splitMessages exactly: the boundary is walked back
  // off any leading tool-result so a tool_use/tool_result pair is never split
  // (which would orphan a function_call_output -> provider 400). See
  // resolveTailStart for the full rationale.
  const tailStart = resolveTailStart(before, keepLast, firstSystemCount);
  const tail = before.slice(tailStart);

  // truncate-oldest (and a region emptied by dropToolResults) has no summary.
  if (!result.summary) {
    return [...head, ...tail];
  }
  // llm-summary and the summarize-* strategies (incl. the llm-summary
  // fallback) replace the compactable middle with a single summary message.
  const summaryRaw = result.messages[firstSystemCount];
  const summaryMessage = rawShapeToMessage(summaryRaw, sessionId);
  return [...head, summaryMessage, ...tail];
}
