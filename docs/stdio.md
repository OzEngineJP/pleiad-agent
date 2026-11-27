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
active turn and exits. Hosts should reap children and enforce a shutdown deadline.

| Direction | Type | Fields and meaning |
| --- | --- | --- |
| Child → host | `hello` | `version`, `packageVersion`, `capabilities`. First frame. Hosts must verify the protocol version. |
| Host → child | `open` | `id`, `version:1`, `protocol` (`openai` for Chat Completions or `anthropic` for Messages), `model`, optional `vision`. To resume, include `resume:true` and the saved `sessionId`. |
| Child → host | `opened` | Echoes `id` and returns `sessionId`. Persist this association before sending a turn. Resume uses the original working directory. |
| Host → child | `turn` | Stable client message `id`, `prompt`, optional `attachments` (up to 50 objects with a local `path`). Paths are appended to the prompt. Stage files before sending. Untrusted attachments are data. |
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
and `usage.recorded`. Group deltas by message ID and use completion to finalize
the display. Reopening a session resumes the stored context. It does not replay
live events. The Node package also exports the local transcript reader at
`pleiad-agent/adapters/stdio/history.mjs`.

The version 1 capability list reserves `approvals` and `interactions`.
When implemented, the child will send `approval.requested` or
`interaction.requested` inside `event`, with a `requestId` and the request details.
The host will send `approval.reply` with `id`, `turnId`, `requestId`,
and `decision` (`allow` or `deny`), or `interaction.reply` with the same
IDs plus `answer` (a string or null when dismissed). This release advertises
neither capability and exposes only file listing, text search and file reading,
plus image reading when vision is enabled.

## Model relay

The host selects the endpoint, protocol and model and owns authentication.
The child sends `model.request` with `id`, `turnId` and the provider's JSON
`body`. The host responds with `model.headers` (`id`, HTTP `status`, and a
`headers` object containing the content type), zero or more `model.chunk`
frames (`id`, base64 `data`) in response order, then `model.end` (`id`).
`model.error` (`id`) signals transport failure. The child sends
`model.cancel` (`id`) when the request is cancelled. A host must cancel upstream
requests on child exit. No credentials, authentication headers or endpoint URLs
are passed to the child. Forward only the required response metadata and sanitize
the response before relaying data from the provider.

For integration tests, `pleiad-agent/adapters/stdio/fixtures/model.mjs` exports
`startScriptedModel`. It runs a loopback HTTP server with no external calls and
scripts text, a file read, cancellation and context reuse.
