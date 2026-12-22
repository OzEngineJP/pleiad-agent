# Standard I/O host protocol (version 1)

Launch `pleiad-agent stdio` with the workspace as its working directory. Use a dedicated
user data directory (`HOME` on Unix, `USERPROFILE` on Windows) shared by the children
that handle a host's sessions. The host owns child lifetime and serializes access to
each session ID, including across host restarts. The child writes diagnostics to stderr.

Each frame is a single UTF-8 JSON object with a string `type`, followed by a line feed.
Newlines inside strings must be JSON escapes. The frame limit is 16 MiB including the
delimiter. Messages may be split across reads or coalesced. Invalid UTF-8, malformed
JSON, oversized input and a partial frame at EOF terminate the connection. The child
attempts to emit `{type:"fatal",code:"invalid_frame"}` first. Clean EOF cancels an
active turn and exits. A pending decision checkpoint survives a disconnect. Hosts should reap children and enforce a shutdown deadline.

### Background work and independent inference

- `complete {id, protocol, model, prompt, reasoningEffort?}` runs a tool-free model request on an unopened process. Relay the usual `model.*` frames using `turnId: id`. The child sends `completion {id, text, usage}` followed by `finished`. Use `interrupt` with that turn ID to cancel. This creates no session, transcript, or hook activity.
- On an open session, `job.start {id, jobId, prompt}` starts a tool-free background model job. Job IDs start with `job:`. The child allows four concurrent jobs, relays model requests with `turnId: jobId`, and saves each terminal result before sending `job.settled {id: jobId, status, text?, usage?}`. `job.status {id, jobId}` retrieves the state. For a job with `recoverable: true`, reissue `job.start` with the same ID and connection to restart it. Retrying a finished or live job only acknowledges the request. `job.stop {id, jobId}` stops a live or recoverable job once. Hosts route model frames for all live jobs.
- `wake {id, items, source?}` injects a synthetic turn while the session is idle. Each item carries a `jobId` and may include `kind`, `status`, and result text. Hosts queue wakes while another turn is running. Reuse the same ID for retries so already recorded input is delivered only once.
- `events.replay {id, after?, limit?}` reads the durable session log. Each `replay.event` carries the request ID, the one-based `sequence`, and the original event with its stable `eventId`. `replay.end` returns the last cursor and whether another page exists. The default and maximum page size is 100. Use the returned cursor as `after` on the same session and use event IDs to reconcile live and replayed events.

### Conversation frames

| Direction | Type | Fields and meaning |
| --- | --- | --- |
| Child → host | `hello` | `version`, `packageVersion`, `capabilities`. First frame. Hosts must verify the protocol version. |
| Host → child | `open` | `id`, `version:1`, `protocol` (`openai` for Chat Completions or `anthropic` for Messages), `model`, optional `vision` and `reasoningEffort` (`minimal`, `low`, `medium`, `high`). To resume, include `resume:true` and the saved `sessionId`. |
| Child → host | `opened` | Echoes `id` and returns `sessionId`. Persist this association before sending a turn. Resume uses the original working directory. |
| Host → child | `turn` | Stable client message `id`, `prompt`, optional `attachments` (up to 50 objects with a local `path`). Paths are appended to the prompt. Stage files before sending. Untrusted attachments are data. |
| Host → child | `mode.set` | Command `id`, active `turnId`, and `mode`. A mode change cancels any pending decision. |
| Host → child | `turn.resume` | Original turn `id` and `requestId`. After `open`, restore the saved decision. |
| Child → host | `approval.request` | Decision `id`, `turnId`, `toolCallId`, `toolName`, `kind`, `summary` and proposed `input`. |
| Child → host | `interaction.request` | Decision `id`, `turnId`, `toolCallId`, `toolName`, `kind`, `summary` and `spec`. |
| Host → child | `approval.resolve` | Command `id`, decision `requestId`, `turnId`, boolean `allow`, optional replacement `content` for `write_file` or `patch` for `apply_patch`. |
| Host → child | `interaction.resolve` | Command `id`, decision `requestId`, `turnId`, boolean `allow`, and `answers` keyed by question ID. |
| Child → host | `decision.cancel` | Decision `id` and `turnId`. Close the card after interruption, mode change or timeout. |
| Host → child | `steer` | New client message `id`, active `turnId`, `prompt`. The child applies the message at the next model round boundary. |
| Host → child | `interrupt` | Command `id` and active `turnId`. Stops the turn and cancels the pending model request. |
| Child → host | `accepted` | Echoes the command `id`. For a turn or steer this acknowledges receipt. |
| Child → host | `delivered` | `turnId`, client message `id`, durable `messageId`. Indicates that input has been saved and handed to the model adapter, or that the same message ID was already saved. |
| Child → host | `event` | `turnId` and agent `event` object, including its `type`. See below. |
| Child → host | `finished` | `turnId`, `outcome` (`ok`, `aborted`, `error`, or `duplicate`). A terminal frame for each accepted turn. |
| Child → host | `error` | Command `id` or null, and machine-readable `code`. Includes `version_mismatch`, `session_missing`, `workspace_mismatch`, `turn_in_progress` and `unsupported_request`. |

Command and message IDs contain 1–128 ASCII letters, digits, colons, underscores
or hyphens. Request IDs are unique among outstanding commands. Message IDs are
unique per conversation and must be reused only for the same input. A saved turn
with the same ID returns `duplicate` without another model call. This also applies
after a stop or crash where the input was already saved. An explicit new message
is needed to ask for another model call. A child exit without `finished` is an
interrupted connection. Hosts should show the failure and avoid automatic retries
with a new message ID. A steer that misses the next round may emit `steer.dropped`
with `clientMessageIds`.

Live events include `assistant.message.delta` and `assistant.reasoning.delta`
(`messageId`, `deltaText`), `assistant.message.completed` (`messageId`, final
`content`), `tool.call.scheduled` (`toolCallId`, `name`, `args`),
`tool.call.started`, `tool.call.completed` (`toolCallId`, `ok`, `result`),
`assistant.message.reset` (`messageId`; discard the text and reasoning shown so far for that message, see "Taking over a connection"), and `usage.recorded`. For Chat Completions, the event carries `costUsd` when the
provider includes a numeric USD total in its usage record, including zero.
Summary calls report usage with `source: "compact"` even when the summary is
discarded. Count each event once, including calls that share a round number.
Group deltas by message ID and use completion to finalize
the display. Reopening a session resumes the stored context. It does not replay
live events. The Node package also exports the local transcript reader at
`pleiad-agent/adapters/stdio/history.mjs`.

## Host tools and pending decisions

With `host-tools`, `open` accepts `mode` and `instructions`. The default for hosts
that omit `mode` is `readonly`. Both `readonly` and `plan` allow local reads and
questions. `default` and `auto` require approval for local writes and host tool calls.
`acceptEdits` preapproves local edits. `bypass` also preapproves host tool calls.
Questions always wait for an answer. For a confirmation (`kind: "approval"`),
reply with `answers: {approval: "approved"}` to confirm. A confirmation leaves the
current mode in force until the host changes it explicitly. Local write paths, including edited patches,
are checked against the workspace in every mode.

The optional `mcpServers` field on `open` is an object keyed by server name, with
`{url,headers}` values for loopback HTTP Model Context Protocol (MCP) servers. Use
an `Authorization: Bearer <token>` header and issue new connections when reopening
a conversation. The child rejects redirects and exposes tools as
`mcp__<server>__<tool>`. Structured results reach the model as tool text. Images
are sent as image blocks on connections opened with `vision:true`. The adapter
disables native shell, browser, desktop and external coding-agent tools.

Persist a card with the session, turn and decision IDs before showing it. With
`resume-decision`, reopen the session and send `turn.resume` to restore the original
card. Hosts may validate the association with `readPendingDecision` exported from
`adapters/stdio/history.mjs`. Repeating the original `turn` while a decision is
pending yields `finished` with `outcome:"error"`. Unanswered decisions time out
after ten minutes while connected. Recovery starts a fresh waiting period.

The checkpoint is consumed before tool execution, so a connection loss after
that point requires a new user message. Completed tools are retained and
unexecuted sibling calls are skipped during recovery. An explicit `interrupt`
cancels the pending checkpoint. Late or repeated replies return `decision_unavailable`.

## History and compaction

`adapters/stdio/history.mjs` exposes `readHistory({homeDir, sessionId, before, after, limit, scope})`.
The default scope is `transcript`. Use `context` for the current model context, including any
compaction summary. Message ID bounds are exclusive and are applied before the limit.
Message IDs, dates and attachment references survive a reopen.

`forkHistory({homeDir, sessionId, before, through, title})` creates a new session and leaves
the parent intact. Supply `before` for a user message or `through` to include a message and
its completed tool results. Omit both to copy the whole conversation.
`rewindHistory({homeDir, sessionId, before})` keeps the session ID and drops the named user
message and later entries from active history. Both operations leave workspace files intact.
The host serializes mutations with turns on the same session.

Send `compact` with a fresh `id` while the session is idle. It uses the normal
model relay and supports `interrupt`. The host receives `accepted`, compaction
events, `context` with an estimated token count, and `finished`. A pending
decision must be resolved or cancelled before compacting. Successful regular
turns also report the context estimate. Compaction preserves the transcript.

Compaction never writes image or other binary data into text: it leaves a short
marker with the type, size and tool. Summaries are capped at 12,000 characters.
When a provider rejects a request as larger than the model's context window, the
agent compacts, shortens oversized payloads it would otherwise keep, and repeats
that model call once. This happens even with auto-compaction off, so `compact.started`
and `compact.applied` can arrive inside a turn. Finished tools do not run again.

## Settings and hooks

In `open`, `settingsSources` accepts `host` or `native` independently for
`instructions`, `skills`, and `hooks`. Omitted sources default to `host`.
Native sources use the user and workspace settings for their selected category.
Set `settingsHome` to an absolute user home when the process has a separate
home for conversation storage.
Model routing and host MCP connections remain controlled by the host.

With `hostHooks: true` and host-owned hooks, the child sends `hook.request`
with `id`, `turnId`, `phase` and `input` before a prompt or before or after a
tool. Reply with `hook.resolve`, the same `id` and `turnId`, and `blocked`. A pre-tool reply may include the replacement argument object as
`updatedInput`. A post-tool reply may include `additionalContext` in the tool
result sent to the model.
A prompt hook can add model input via `additionalContext`. Prompt and pre-tool
hooks may block their operation. Hooks are skipped in read-only and plan modes,
and pending host requests are cancelled on interruption.

## Model relay

The host selects the endpoint, protocol and model and owns authentication.
The child sends `model.request` with `id`, `turnId` and the provider's JSON
`body`. The host responds with `model.headers` (`id`, HTTP `status`, and a
`headers` object containing the content type), zero or more `model.chunk`
frames (`id`, base64 `data`) in response order, then `model.end` (`id`).
`model.error` (`id`) signals transport failure. The child sends
`model.cancel` (`id`) when the request is cancelled. A host must cancel upstream
requests on child exit. No model credentials, provider authentication headers or provider endpoint URLs
are passed to the child. Forward only the required response metadata and sanitize
the response before relaying data from the provider.

### Taking over a connection that is waiting for a model answer

A host process may be replaced while the child keeps running (for example a host
update behind a process that holds the child's pipes). The new host cannot know how
much of an outstanding `model.request` the previous host relayed. With the
`model-retry` capability it sends `model.retry` (`id`) for the last `model.request`
it finds without a recorded answer. The child then:

- before `model.headers`: writes the same `model.request` again, with the same `id`;
- after `model.headers`: drops the partial answer, sends `model.cancel` for that `id`,
  and starts the round again with a new `model.request` and a new `id`. It emits the live
  event `assistant.message.reset` (`messageId`) first. Discard everything shown for that
  message ID (text and reasoning); the answer is streamed again from the start. Usage is
  recorded only for the answer that completes.

`model.retry` for an `id` that is unknown or already answered in full is ignored, so a
host may send it without checking. `model.cancel` for an unknown `id` must be ignored
by the host. Tool and approval requests are handled as before: re-send `*.resolve` for a
pending decision, or reopen with `turn.resume` when the child itself was lost.

For local ChatGPT plan usage, the `hello` frame advertises `openai-chatgpt`.
Hosts can choose `model.protocol: "openai-chatgpt"` for interactive turns.
Use `pleiad-agent/adapters/stdio/chatgpt.mjs` in the host to manage local
sign-in, list authorized models and relay `model.request` to the public
Responses API. Keep the OAuth credentials in the host process. The child
sends namespaced function tools and uses streaming with `store: false`.
Managed cloud hosts must not select this protocol.

For integration tests, `pleiad-agent/adapters/stdio/fixtures/model.mjs` exports
`startScriptedModel`. It runs a loopback HTTP server with no external calls and
scripts text, a file read, cancellation and context reuse.
