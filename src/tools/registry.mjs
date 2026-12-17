import { applyUnifiedPatch, listFiles, readTextFile, searchFiles, writeTextFile } from "./filesystem.mjs";
import { editFile, matchEdit } from "./edit.mjs";
import { runGlob } from "./glob.mjs";
import { runGrep } from "./grep.mjs";
import { runShell, runShellKill, runShellLogs, runShellStatus, runShellWait } from "./shell.mjs";
import { runAgentJobStatus, runAgentJobWait, runAgentJobKill, runAgentJobList } from "./agent-job.mjs";
import { getSharedJobRegistry } from "../jobs/delegated-jobs.mjs";
import { createAgentDriver } from "../jobs/agent-driver.mjs";
import { runWebFetch, runWebSearch } from "./web-search.mjs";
import { runWebBrowserAction, isWebBrowserMutationStep, getWebBrowserAvailability } from "./web-browser.mjs";
import { runDesktopAction, getDesktopActionAvailability } from "./desktop.mjs";
import { viewImage } from "./view-image.mjs";
import { askImage } from "./ask-image.mjs";
import { providerSupportsVision, resolveVisionProviderId } from "../providers/vision.mjs";
import { classifyCommand } from "../safety/command-classifier.mjs";
import { requestApproval } from "../safety/approval.mjs";
import { createSafeFetch } from "../safety/safe-fetch.mjs";
import { getProxyAwareFetch } from "../safety/proxy-fetch.mjs";
import { isToolResult } from "../core/types/tool-result.mjs";
import { getInvalidToolArgs } from "../providers/format/tool-args.mjs";
import { writeMemory as writeMemoryFile, loadMemoryIndex } from "../memory/store.mjs";
import { readFile } from "node:fs/promises";
import path from "node:path";

async function readPriorContent(cwd, filePath) {
  if (!filePath) return null;
  try {
    const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
    return await readFile(resolved, "utf8");
  } catch {
    return null;
  }
}

function simulateEdit(before, oldString, newString, replaceAll) {
  if (typeof before !== "string" || typeof oldString !== "string" || typeof newString !== "string") return null;
  const { needle, replacement, offsets } = matchEdit(before, oldString, newString);
  if (offsets.length === 0) return before;
  if (replaceAll) return before.split(needle).join(replacement);
  return `${before.slice(0, offsets[0])}${replacement}${before.slice(offsets[0] + needle.length)}`;
}

/**
 * Deferred tool tier — token-cost reduction (2026-06-07 audit).
 *
 * The full 33-tool catalog serializes to ~19KB of JSON and is re-sent to the
 * provider on EVERY round of EVERY session. The heavy, rarely-used tail
 * (browser/desktop/background jobs/Atlassian, ~9.8KB combined) is therefore
 * NOT sent by default: the model sees only a one-line summary per tool inside
 * the `load_tools` meta-tool description, and full schemas are appended to
 * the tool list only after the session loads them.
 *
 * Robustness: deferral only shapes what schemas are SENT — dispatch in
 * `executeToolCall` never checks it. A model that calls a deferred tool
 * directly (it knows the name from the summary list) is executed normally
 * and the tool is auto-loaded for subsequent rounds (conversation.mjs
 * `#noteDeferredTools`), so a model that skips `load_tools` loses nothing.
 *
 * Prompt-cache stability: loaded schemas are APPENDED in load order after
 * the `load_tools` definition, and the summary list inside `load_tools` is
 * static — the tools-array prefix stays byte-identical across rounds, which
 * is what DeepSeek auto-caching / future cache_control breakpoints key on.
 * Kill switch: `settings.tools.deferredLoading = false` restores the full
 * catalog.
 */
const DEFERRED_TOOL_SUMMARIES = Object.freeze({
  web_browser: "drive a persistent HEADED browser visible in the noVNC desktop — renders real pixels, the right tool for 'open this page in a browser' / viewing rendered web pages (navigate/click/fill/snapshot/screenshot)",
  desktop_action: "control the OS-level virtual desktop via xdotool/scrot (raw mouse/keyboard/screenshot) — NOT a browser",
  shell_job: "manage long-running background shell jobs (start/status/logs/wait/kill)",
  agent_job: "manage background child agents started by spawn_agent with runInBackground:true (status/wait/kill/list) — action:\"wait\" blocks for a child's result when you want it right now (otherwise it reaches you automatically in a later turn)",
});

export const DEFERRED_TOOL_NAMES = new Set(Object.keys(DEFERRED_TOOL_SUMMARIES));

/**
 * Optional display-dependent tools (ADR 0030 D5). `web_browser` /
 * `desktop_action` require an X display plus backing binaries that only the
 * reference runtime image guarantees; a self-hosted pleiad-agent on a bare
 * host must degrade cleanly. Availability is probed once and cached (probing
 * per call would stat PATH on every model round): unavailable tools are
 * dropped from the catalog AND from the `load_tools` summary, so the model
 * never sees them. One notice line reports what was disabled and why, so
 * self-hosters can diagnose (install xdotool/scrot/agent-browser/chromium
 * or export DISPLAY to re-enable). The cache is dropped on settings/secrets
 * hot-reload via invalidateDisplayToolAvailability (serve wires it), so a
 * fix applied through secrets.json — e.g. AGENT_BROWSER_EXECUTABLE_PATH —
 * re-enables the tools for NEW sessions without a process restart; embedding
 * hosts that mutate process.env after startup can call it directly. The
 * web_browser probe also honors settings.tools.browser overrides
 * (binary/executablePath/display/headed), mirroring what execution-time
 * buildEnv resolves. Detectors + logger are injectable for tests; the cached
 * default path is what production consumers hit.
 *
 * Embedded hosts (e.g. a desktop app whose main process creates sessions):
 * call `primeDisplayToolAvailability({ settings, logger })` BEFORE the first
 * session to receive the notice yourself (or pass `logger: null` to silence
 * it). The default logger prints each distinct notice once per process, so
 * re-probes after a hot reload do not repeat the same line.
 */
let displayToolAvailabilityCache = null;
const warnedDisplayToolNotices = new Set();

function defaultDisplayToolLogger(line) {
  if (warnedDisplayToolNotices.has(line)) return;
  warnedDisplayToolNotices.add(line);
  console.warn(line);
}

export function detectDisplayToolAvailability({
  settings,
  desktopAvailability = getDesktopActionAvailability,
  webBrowserAvailability = getWebBrowserAvailability,
  logger = defaultDisplayToolLogger
} = {}) {
  const availability = {
    web_browser: webBrowserAvailability({ settings }),
    desktop_action: desktopAvailability()
  };
  const disabled = Object.entries(availability).filter(([, entry]) => entry?.available === false);
  if (disabled.length > 0 && typeof logger === "function") {
    logger(`[tools] disabled (unsupported environment): ${disabled.map(([name, entry]) => `${name} — ${entry.reason}`).join("; ")} — re-probed on settings/secrets hot-reload, otherwise restart to re-enable`);
  }
  return availability;
}

function resolveDisplayToolAvailability(settings) {
  if (!displayToolAvailabilityCache) displayToolAvailabilityCache = detectDisplayToolAvailability({ settings });
  return displayToolAvailabilityCache;
}

/**
 * Probe (and cache) display-tool availability EARLY, with a caller-supplied
 * logger. The TUI uses this so the `[tools] disabled …` warning does not
 * console.warn its way onto the screen above the welcome banner: it primes the
 * cache with a collector, prints the banner, then shows a dim one-line summary
 * underneath (P3b-3). Session creation afterwards hits the cache and warns
 * nothing. Embedding hosts use it the same way to receive the notice instead
 * of the default console output; `logger: null` silences it. No-op when the
 * cache is already warm.
 *
 * @param {{ settings?: object, logger?: ((line: string) => void) | null }} options
 * @returns {{ web_browser: object, desktop_action: object }}
 */
export function primeDisplayToolAvailability({ settings, logger } = {}) {
  if (!displayToolAvailabilityCache) {
    displayToolAvailabilityCache = detectDisplayToolAvailability({
      settings,
      ...(logger !== undefined ? { logger } : {})
    });
  }
  return displayToolAvailabilityCache;
}

/**
 * Drop the cached availability so the next registration re-probes the
 * environment. Called by the serve hot-reload after secrets/user-env are
 * re-applied to process.env; exported for embedding hosts too.
 */
export function invalidateDisplayToolAvailability() {
  displayToolAvailabilityCache = null;
}

// The summary list only names AVAILABLE deferred tools (availability is
// cached, changing only on hot-reload re-probe, so the description — and with
// it the tools-array prefix the prompt cache keys on — stays byte-identical
// across rounds).
function buildLoadToolsDefinition(availability) {
  return {
    type: "function",
    function: {
      name: "load_tools",
      description: "Load additional tools into this session. These tools exist but their full schemas are withheld to save context: "
        + Object.entries(DEFERRED_TOOL_SUMMARIES)
          .filter(([name]) => availability?.[name]?.available !== false)
          .map(([name, summary]) => `${name} (${summary})`).join("; ")
        + ". Call load_tools with the names you need and their full schemas become available from the next round. Calling a listed tool directly also works — it is auto-loaded on first use.",
      parameters: {
        type: "object",
        properties: {
          names: {
            type: "array",
            items: { type: "string" },
            description: "Deferred tool names to load (from the list in this description)."
          }
        },
        required: ["names"]
      }
    }
  };
}

/**
 * Shape the tool list for one model round: core tools (schemas always sent)
 * + `load_tools` + any deferred tools the session has loaded, appended in
 * load order. Pass-through when disabled. Unknown names in `loadedTools`
 * (e.g. a tool removed in a newer build) are ignored.
 */
export function selectToolDefinitions(definitions, { loadedTools = [], enabled = true, settings, availability = resolveDisplayToolAvailability(settings) } = {}) {
  if (!enabled) return definitions ?? [];
  const all = definitions ?? [];
  const core = all.filter((tool) => !DEFERRED_TOOL_NAMES.has(tool?.function?.name));
  const byName = new Map(all.map((tool) => [tool?.function?.name, tool]));
  const loaded = [];
  const seen = new Set();
  for (const name of loadedTools) {
    if (!DEFERRED_TOOL_NAMES.has(name) || seen.has(name)) continue;
    seen.add(name);
    const def = byName.get(name);
    if (def) loaded.push(def);
  }
  return [...core, buildLoadToolsDefinition(availability), ...loaded];
}

export function getToolDefinitions({ settings, availability = resolveDisplayToolAvailability(settings) } = {}) {
  return [
    {
      type: "function",
      function: {
        name: "request_user_action",
        description: "Request structured input from a client that supports it. Use survey for a set of questions, env_vars for the names of settings to configure, or approval for explicit confirmation.",
        parameters: {
          type: "object",
          properties: {
            kind: { type: "string", description: "Interaction kind: 'survey' | 'env_vars' | 'approval'." },
            summary: { type: "string", description: "One-line, human-readable description of what you are asking for and why." },
            spec: {
              type: "object",
              description: "Fields for the selected kind. Survey takes questions with id, prompt, type, optional choices and required. Environment setup takes keys with key and optional label or isSecret. Approval takes subject and optional detail."
            }
          },
          required: ["kind"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "list_files",
        description: "List files and directories on the agent's filesystem (read-only).",
        parameters: {
          type: "object",
          properties: {
            dirPath: { type: "string", description: "Workspace-relative directory path. Defaults to ." }
          },
          required: []
        }
      }
    },
    {
      type: "function",
      function: {
        name: "view_image",
        description: "Load an image file from the workspace so you can actually SEE it (vision). Use this to inspect screenshots, diagrams, design mockups, or any image evidence — e.g. after web_browser/desktop_action saves a screenshot, view_image the saved path to read what's on screen. Supported formats: png, jpeg, gif, webp.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Path to the image file (workspace-relative or absolute)." }
          },
          required: ["path"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "ask_image",
        description: "Ask a vision-capable AI a specific question about an image file and get its answer as text (the image itself never enters this conversation). Use this to inspect screenshots, diagrams, design mockups, or any image evidence — e.g. after web_browser/desktop_action saves a screenshot, ask_image the saved path with a focused question like 'read the error message' or 'which button is highlighted and where is it?'. Be specific in the prompt: the vision AI sees only the image and your question. Supported formats: png, jpeg, gif, webp.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Path to the image file (workspace-relative or absolute)." },
            prompt: { type: "string", description: "The question to ask about the image. Include all context the vision AI needs — it cannot see this conversation." }
          },
          required: ["path", "prompt"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "spawn_agent",
        description: "Run a bounded child coding agent task. The child can inspect the workspace and returns its final text result. By DEFAULT this call waits for the child to finish and hands you its result. Set runInBackground:true ONLY when you want several children working at the same time — it returns a jobId immediately. You do NOT have to collect a background child: when it finishes you are woken automatically in a new turn with its result, so it is fine to keep working or to give your final answer meanwhile. Use `agent_job` action:\"wait\" (one call per jobId) only when you want to BLOCK here and have the result right now.",
        parameters: {
          type: "object",
          properties: {
            task: { type: "string", description: "Concrete task for the child agent." },
            cwd: { type: "string", description: "Optional workspace-relative cwd for the child agent." },
            runInBackground: { type: "boolean", description: "Detach and return a jobId immediately instead of waiting. ONLY for running several children in parallel. The result reaches you automatically in a later turn; agent_job action:\"wait\" is only for blocking on it now." }
          },
          required: ["task"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "write_file",
        description: "Write a UTF-8 text file inside the workspace. Requires approval.",
        parameters: {
          type: "object",
          properties: {
            filePath: { type: "string", description: "Workspace-relative file path." },
            content: { type: "string", description: "Full file content to write." }
          },
          required: ["filePath", "content"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "apply_patch",
        description: "Apply a unified diff patch to existing text files inside the workspace. Requires approval.",
        parameters: {
          type: "object",
          properties: {
            patch: { type: "string", description: "Unified diff patch." }
          },
          required: ["patch"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "Edit",
        description: "Replace exactly one occurrence (or all occurrences with replace_all) of old_string in a workspace file. The match is exact and case-sensitive.",
        parameters: {
          type: "object",
          properties: {
            filePath: { type: "string", description: "Workspace-relative file path." },
            oldString: { type: "string", description: "The exact substring to replace." },
            newString: { type: "string", description: "The replacement substring. Must differ from oldString." },
            replaceAll: { type: "boolean", description: "Replace every occurrence instead of requiring exactly one." }
          },
          required: ["filePath", "oldString", "newString"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read a UTF-8 text file on the agent's filesystem (read-only access; tickets often need to read ../memo.md or knowledge/ from the ticket dir above cwd). Large files are windowed: a truncated result tells you the offset to continue from.",
        parameters: {
          type: "object",
          properties: {
            filePath: { type: "string", description: "Workspace-relative file path." },
            maxBytes: { type: "number", description: "Maximum content length to return (default 64000)." },
            offset: { type: "number", description: "Character offset to start reading from (for paging large files)." }
          },
          required: ["filePath"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "search_files",
        description: "Search text files on the agent's filesystem for an exact substring (read-only access; tickets often need to search ../ or knowledge/ from the ticket dir above cwd).",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Exact substring to search for." },
            dirPath: { type: "string", description: "Workspace-relative directory path. Defaults to ." },
            maxResults: { type: "number", description: "Maximum number of matches to return." }
          },
          required: ["query"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "Glob",
        description: "Find workspace files by glob pattern (*, **, ?, {a,b}). Honours .gitignore via ripgrep when available.",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Glob pattern, e.g. **/*.mjs" },
            dirPath: { type: "string", description: "Workspace-relative directory path. Defaults to ." },
            maxResults: { type: "number", description: "Maximum number of paths to return." }
          },
          required: ["pattern"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "Grep",
        description: "Search workspace text files with a JavaScript regex. Honours .gitignore via ripgrep when available.",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Regex pattern. JS regex syntax (`new RegExp`)." },
            dirPath: { type: "string", description: "Workspace-relative directory path. Defaults to ." },
            glob: { type: "string", description: "Optional glob filter applied to file names." },
            maxResults: { type: "number", description: "Maximum number of matching lines to return." },
            contextLines: { type: "number", description: "Lines of context to include with ripgrep." },
            caseInsensitive: { type: "boolean", description: "Match case-insensitively." }
          },
          required: ["pattern"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "run_shell",
        description: "Run a non-interactive shell command in the workspace and wait for it to finish (default — finite commands like installs, builds, tests, and `pleiad-agent task complete` should run in the FOREGROUND; output streams as progress so long commands are safe). Destructive, network, install, and redirection commands require user approval. Set runInBackground:true ONLY for processes that never exit (dev servers, watchers) or are expected to outlast ~25 minutes; manage those via shell_job (status/logs/wait/kill).",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string", description: "Shell command to run." },
            timeoutMs: { type: "number", description: "Foreground timeout in milliseconds (default 300000). Raise for known-slow commands. (pleiad-agent `run loop` / `run task` drives auto-extend to a multi-hour ceiling — no need to set this for them.)" },
            runInBackground: { type: "boolean", description: "Detach and return a shellId immediately. ONLY for never-exiting / very long processes." }
          },
          required: ["command"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "shell_job",
        description: "Manage a background shell started by run_shell with runInBackground:true. action=status: inspect liveness/exit code. action=logs: read accumulated stdout/stderr. action=wait: BLOCK until the job exits (preferred over polling status in a loop — one call instead of many). action=kill: send a signal.",
        parameters: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["status", "logs", "wait", "kill"], description: "Operation to perform on the job." },
            shellId: { type: "string", description: "ID returned from run_shell." },
            stream: { type: "string", description: "logs only: stdout | stderr | both." },
            tail: { type: "number", description: "logs only: return only the last N lines." },
            waitMs: { type: "number", description: "wait only: max wait in milliseconds (default 600000). Returns with timedOut:true if still running." },
            signal: { type: "string", description: "kill only: POSIX signal name (SIGTERM/SIGKILL/SIGINT)." },
            graceMs: { type: "number", description: "kill only: wait this long for graceful exit before SIGKILL." }
          },
          required: ["action", "shellId"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "agent_job",
        description: "Manage a background child agent started by spawn_agent with runInBackground:true. A background child's result also reaches you on its own — you are woken in a new turn when it finishes — so none of these actions is mandatory. action=wait: BLOCK until the child finishes and return its result, for when you want it RIGHT NOW (preferred over polling status in a loop: one call instead of many). action=status: inspect the child's state and recent activity without blocking. action=kill: stop the child. action=list: list this conversation's child agent jobs. You can only reach children YOU started.",
        parameters: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["status", "wait", "kill", "list"], description: "Operation to perform on the child agent job." },
            jobId: { type: "string", description: "jobId returned by spawn_agent with runInBackground:true. Required for status/wait/kill; ignored by list." },
            waitMs: { type: "number", description: "wait only: max wait in milliseconds (default 600000). Returns with timedOut:true if the child is still running." },
            tail: { type: "number", description: "status/wait only: return only the last N activity events (default 20)." }
          },
          required: ["action"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "TodoWrite",
        description: "Replace the agent's running todo list. Provide the full list each call (Claude Code semantics). Use this to track multi-step work.",
        parameters: {
          type: "object",
          properties: {
            todos: {
              type: "array",
              description: "Full new todo list. Each todo: { content, activeForm, status: pending|in_progress|completed }.",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  content: { type: "string" },
                  activeForm: { type: "string" },
                  status: { type: "string" }
                },
                required: ["content", "status", "activeForm"]
              }
            }
          },
          required: ["todos"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "WriteMemory",
        description: "Persist a memory entry to ~/.pleiad-agent/memory/. Use sparingly for facts the user wants remembered across sessions.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Short memory title." },
            description: { type: "string", description: "One-line description." },
            type: { type: "string", description: "user | feedback | project | reference" },
            body: { type: "string", description: "Memory body (markdown)." }
          },
          required: ["name", "description", "type", "body"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "ReadMemory",
        description: "List the user's memory entries (titles + descriptions) so the agent can pick which to recall.",
        parameters: {
          type: "object",
          properties: {
            type: { type: "string", description: "Optional filter: user | feedback | project | reference" }
          },
          required: []
        }
      }
    },
    {
      type: "function",
      function: {
        name: "WebSearch",
        description: "Search the web. Returns a list of { title, url, snippet }. Backend (tavily, brave, serper, google-cse, duckduckgo) and credentials are configured in settings.tools.webSearch. Egress is gated by PLEIAD_AGENT_NET_ALLOW.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search query." },
            maxResults: { type: "number", description: "Max number of results (1-20). Defaults to settings.tools.webSearch.defaultMaxResults." }
          },
          required: ["query"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "WebFetch",
        description: "Fetch a URL over HTTPS and return the (truncated) response body as text. Egress is gated by PLEIAD_AGENT_NET_ALLOW. Use this to inspect a page found via WebSearch.",
        parameters: {
          type: "object",
          properties: {
            url: { type: "string", description: "Absolute URL to fetch." },
            maxBytes: { type: "number", description: "Maximum number of body bytes to return." }
          },
          required: ["url"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "web_browser",
        description: "Drive a persistent browser (agent-browser, headed and visible in the noVNC desktop) for web automation. The browser stays alive across calls, so the workflow is: navigate -> snapshot (returns the page's interactive elements as @refs like @e2) -> click/fill the @ref you just saw -> snapshot again. Prefer @refs from a fresh snapshot over CSS selectors. Screenshots use workspace-relative paths (view_image them to actually see the page).",
        parameters: {
          type: "object",
          properties: {
            steps: {
              type: "array",
              description: "Ordered steps run against the live browser. Actions: navigate, snapshot, click, fill, type, press, get_text, screenshot, wait, scroll, back, reload.",
              items: {
                type: "object",
                properties: {
                  action: { type: "string", description: "navigate | snapshot | click | fill | type | press | get_text | screenshot | wait | scroll | back | reload" },
                  url: { type: "string", description: "URL for navigate steps." },
                  ref: { type: "string", description: "Element ref from a prior snapshot, e.g. \"@e2\" (preferred for click/fill/get_text)." },
                  selector: { type: "string", description: "CSS selector alternative to ref for click/fill/get_text/wait." },
                  text: { type: "string", description: "Text to fill (fill: clear+type into a ref) or type as keystrokes (type: into the focused element)." },
                  keys: { type: "string", description: "Key for press steps, e.g. \"Enter\", \"Tab\", \"Control+a\"." },
                  interactiveOnly: { type: "boolean", description: "snapshot: only interactive elements (buttons/inputs/links). Defaults true." },
                  compact: { type: "boolean", description: "snapshot: compact format. Defaults true." },
                  path: { type: "string", description: "Workspace-relative screenshot output path." },
                  fullPage: { type: "boolean", description: "screenshot: capture the full page. Defaults false (viewport only)." },
                  annotate: { type: "boolean", description: "screenshot: overlay numbered labels on interactive elements (helpful for vision)." },
                  ms: { type: "number", description: "wait: milliseconds to wait (or pass selector to wait for an element)." },
                  direction: { type: "string", description: "scroll: up | down | left | right. Defaults down." },
                  px: { type: "number", description: "scroll: pixels to scroll." }
                },
                required: ["action"]
              }
            }
          },
          required: ["steps"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "desktop_action",
        description: "Operate the runtime container's virtual desktop (Xvfb, visible in noVNC). Run an ordered sequence of OS-level actions: screenshot of the whole desktop, mouse_move, mouse_click, type (keyboard text), key (key combo like 'Return' or 'ctrl+c'). Backed by xdotool + scrot.",
        parameters: {
          type: "object",
          properties: {
            steps: {
              type: "array",
              description: "Ordered desktop steps. Supported actions: screenshot, mouse_move, mouse_click, type, key.",
              items: {
                type: "object",
                properties: {
                  action: { type: "string", description: "screenshot | mouse_move | mouse_click | type | key" },
                  x: { type: "integer", description: "Absolute X coordinate for mouse_move / mouse_click." },
                  y: { type: "integer", description: "Absolute Y coordinate for mouse_move / mouse_click." },
                  button: { type: "string", description: "Mouse button for mouse_click: left | middle | right. Defaults to left." },
                  text: { type: "string", description: "Text to type for the type action." },
                  keys: { type: "string", description: "Key combo for the key action, xdotool syntax (e.g. 'Return', 'ctrl+c', 'alt+Tab'). Space separates chained combos." },
                  path: { type: "string", description: "Workspace-relative output path for screenshot." },
                  delayMs: { type: "number", description: "Optional delay between keystrokes (type) or pre-shot wait (screenshot) in milliseconds." }
                },
                required: ["action"]
              }
            }
          },
          required: ["steps"]
        }
      }
    },
    // ADR 0030 D5: display-dependent tools are registered only where they can
    // actually run (see detectDisplayToolAvailability above).
  ].filter((tool) => availability?.[tool.function.name]?.available !== false);
}

/**
 * Drop image tools that cannot work under the active settings:
 *  - `view_image` requires a vision-capable MAIN provider (it routes the image
 *    into the conversation itself); exposing it to a text-only model is a trap
 *    that 400s the turn.
 *  - `ask_image` requires a configured vision delegate (settings.visionProvider).
 * Everything else passes through. Sessions apply this to getToolDefinitions()
 * output before handing tools to the model.
 */
export function filterToolDefinitionsForSettings(definitions, settings) {
  const mainProvider = settings?.providers?.[settings?.defaultProvider];
  const mainHasVision = providerSupportsVision(mainProvider);
  const hasVisionDelegate = resolveVisionProviderId(settings) != null;
  return (definitions ?? [])
    .filter((tool) => {
      const name = tool?.function?.name;
      if (name === "view_image") return mainHasVision;
      if (name === "ask_image") return hasVisionDelegate;
      return true;
    })
    .map((tool) => {
      // web_browser's description steers the model to view_image for reading
      // screenshots; when view_image is hidden (text-only main), point at
      // ask_image instead so the guidance doesn't reference a missing tool.
      if (!mainHasVision && tool?.function?.name === "web_browser" && typeof tool.function.description === "string") {
        const replacement = hasVisionDelegate
          ? "ask_image the saved path with a focused question to read what's on screen"
          : "the current model cannot view screenshots; prefer snapshot/get_text";
        const description = tool.function.description.replace(
          "view_image them to actually see the page",
          replacement
        );
        return { ...tool, function: { ...tool.function, description } };
      }
      return tool;
    });
}

const READ_ONLY_TOOLS = new Set([
  "list_files", "read_file", "search_files", "Glob", "Grep",
  // load_tools only widens the SENT schema list (dispatch is unaffected);
  // read-only turns still need it to reach the deferred read tools
  // and the mutation backstop in conversation.mjs
  // keeps anything it loads from actually writing.
  "load_tools",
  // shell_job: status/logs/wait are reads; the kill action is still gated as
  // a mutation per-call inside the dispatch (the name-level classification
  // only drives scheduling + read-only tool filtering, where exposing
  // shell_job is safe — a read-only session can't start a shell to kill).
  "shell_job",
  // agent_job: same shape as shell_job — status/wait/list are reads; the kill
  // action is gated as a mutation per-call inside the dispatch (the name-level
  // classification only drives scheduling + read-only tool filtering, and
  // exposing agent_job there is safe: a read-only turn can't spawn a child to
  // kill). Keeping it read-only ALSO matters for scheduling — mutation tools
  // run serially, which would defeat waiting on several children at once.
  "agent_job",
  "TodoWrite", "ReadMemory",
  // request_user_action asks the user for input — benign, so it stays available
  // even in read-only turns and is not classified as a mutation.
  "request_user_action",
  "WebSearch", "WebFetch"
]);

export function isMutationTool(name) {
  return !READ_ONLY_TOOLS.has(name);
}

function makeSkippedResult(kind, summary, extra = {}) {
  return {
    kind,
    summary,
    data: { skipped: true, error: "User denied approval", ...extra }
  };
}

// Runtime enforcement of the required args each tool's schema already declares.
// The JSON Schemas ride to the model but nothing enforced them on dispatch, so a
// truncated/malformed argument stream (input_json_delta cut off at max_tokens,
// or a mis-keyed field) reached the handler with the field simply absent — e.g.
// write_file with no filePath, which threw a cryptic TypeError deep in
// path.isAbsolute(undefined). Validating here turns that into a clear ok:false
// result (the throw becomes a tool_result the scheduler tags ok:false) the model
// can recover from by retrying with complete arguments.
const SCHEMA_TYPE_CHECKS = {
  string: (v) => typeof v === "string",
  number: (v) => typeof v === "number" && Number.isFinite(v),
  integer: (v) => typeof v === "number" && Number.isInteger(v),
  boolean: (v) => typeof v === "boolean",
  array: (v) => Array.isArray(v),
  object: (v) => v !== null && typeof v === "object" && !Array.isArray(v)
};

let toolArgSchemaCache = null;
function getToolArgSchemas() {
  if (toolArgSchemaCache) return toolArgSchemaCache;
  const map = new Map();
  // Build from the FULL, UNFILTERED tool set: passing an explicit empty
  // `availability` bypasses getToolDefinitions' display-availability filter
  // (which drops web_browser/desktop_action when no X display is present) AND
  // avoids seeding the process-wide availability cache with no settings.
  // Validation must cover every tool regardless of the runtime environment, and
  // required/type are static per tool (availability only shapes which schemas
  // are SENT to the model, not their contents), so this is cached once.
  for (const def of getToolDefinitions({ availability: {} })) {
    const fn = def?.function;
    if (!fn || typeof fn.name !== "string") continue;
    const params = fn.parameters ?? {};
    map.set(fn.name, {
      required: Array.isArray(params.required) ? params.required : [],
      properties: params.properties && typeof params.properties === "object" ? params.properties : {}
    });
  }
  toolArgSchemaCache = map;
  return map;
}

function typeName(value) {
  return Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
}

/**
 * Throw a clear, model-recoverable error when a tool call's arguments are
 * unusable — either an unparseable/truncated arg stream (flagged by the
 * provider layer via an invalid-args marker) or a schema-required field that is
 * missing or the wrong type. Tools without a registered schema (MCP, and any
 * caller-supplied name) are left untouched.
 */
export function validateToolArgs(name, args) {
  const invalid = getInvalidToolArgs(args);
  if (invalid) {
    const cause = invalid.truncated
      ? "its arguments were truncated (the response reached its output-token limit before the JSON was complete)"
      : "its arguments were not valid JSON";
    throw new Error(`${name} could not run because ${cause}. Retry the call with complete, well-formed arguments.`);
  }
  const schema = getToolArgSchemas().get(name);
  if (!schema) return;
  const bag = args && typeof args === "object" ? args : {};
  for (const key of schema.required) {
    const declaredType = schema.properties[key]?.type;
    const value = bag[key];
    if (value === undefined || value === null) {
      throw new Error(`${name} requires "${key}"${typeof declaredType === "string" ? ` (${declaredType})` : ""} but it was missing — arguments may have been truncated; retry with complete arguments.`);
    }
    const check = typeof declaredType === "string" ? SCHEMA_TYPE_CHECKS[declaredType] : null;
    if (check && !check(value)) {
      throw new Error(`${name} requires "${key}" to be ${declaredType} but got ${typeName(value)} — retry with complete, well-formed arguments.`);
    }
  }
}

/**
 * Execute a tool call with approval gating.
 *
 * Phase 4: the approval gate is now keyed by `{ kind, summary, mutation }`
 * (no more `{ required, message }`). `approvalRequester` evaluates
 * `settings.permissions` and may emit `approval.requested` via an
 * ApprovalCoordinator if a coordinator is wired through `requestApproval`.
 */
export async function executeToolCall({
  name,
  args,
  cwd,
  settings,
  // Effective approval mode for this turn. Defaults to settings.approvalMode so
  // existing direct callers are unchanged; the session threads its per-turn
  // override (activeApprovalMode ?? settings) here so `gate` and safe-fetch
  // honor a full-auto worker turn without reading settings.approvalMode raw.
  approvalMode = settings?.approvalMode,
  approvalRequester = requestApproval,
  // UIR (User Interaction Request): a generic, NON-gated round-trip that asks
  // the user for structured input. Distinct from approvalRequester (a gate).
  // Null when no surface is wired → request_user_action returns a skipped result.
  interactionRequester = null,
  shellRunner = runShell,
  childAgentRunner,
  // Delegated-job registry the spawn_agent path routes through (ADR 0029 P3).
  // Injectable for tests; defaults to the process-wide shared registry.
  jobRegistry,
  // event-wake (issue #143): the calling session's wake supervisor, when it has
  // one. Background spawns register with it so a settle after the turn ends can
  // wake the conversation; the tools that JOIN background work tell it to
  // forget what they already delivered. Null for direct / headless callers —
  // every call below is optional-chained.
  wakeSupervisor = null,
  todoStore = null,
  webSearchRunner = runWebSearch,
  webFetchRunner = runWebFetch,
  fetchImpl,
  webBrowserActionRunner = runWebBrowserAction,
  desktopActionRunner = runDesktopAction,
  onProgress = null,
  // The turn's AbortSignal. Forwarded to the tools that can actually stop
  // mid-flight: run_shell (kills its process group) and shell_job wait (breaks
  // its poll loop). Null for direct/headless callers → unchanged behavior.
  signal = null,
  // Owning AgentSession id (ADR 0037 D4): stamped onto delegated jobs spawned
  // by this call (background run_shell / spawn_agent) so the session snapshot
  // can dehydrate/rehydrate ITS jobs across a Pod restart. Null for direct /
  // headless callers.
  sessionId = null
}) {

  async function gate({ kind, summary, mutation, payload }) {
    return approvalRequester({
      kind,
      summary,
      mutation,
      approvalMode,
      permissions: settings?.permissions,
      payload
    });
  }

  /**
   * event-wake (issue #143): an `agent_job` status/wait that came back TERMINAL
   * has delivered the child's outcome into the transcript, so the supervisor
   * must forget it — otherwise the settle it is already holding would wake the
   * session to report the very thing the model just read. A still-running job
   * is left alone: nothing was delivered yet.
   */
  function collectSettledChild(toolResult) {
    const data = toolResult?.data;
    if (data?.status !== "completed" && data?.status !== "failed") return;
    wakeSupervisor?.collect({ jobId: data.jobId ?? args?.jobId, status: data.status });
  }

  // Enforce the tool's declared required args before dispatch (see
  // validateToolArgs) so a truncated/missing argument surfaces as a clear,
  // retryable tool result instead of crashing the handler.
  validateToolArgs(name, args);

  let result;

  if (name === "list_files") {
    const dirPath = args.dirPath ?? ".";
    const allowed = await gate({ kind: "list_files", summary: dirPath, mutation: false });
    result = allowed
      ? await listFiles({ cwd, dirPath })
      : makeSkippedResult("list_files", `Skipped listing: ${dirPath}`, { dirPath });
  } else if (name === "read_file") {
    const allowed = await gate({ kind: "read_file", summary: args.filePath, mutation: false });
    result = allowed
      ? await readTextFile({ cwd, filePath: args.filePath, maxBytes: args.maxBytes, offset: args.offset })
      : makeSkippedResult("read_file", `Skipped reading: ${args.filePath}`, { filePath: args.filePath });
  } else if (name === "view_image") {
    const allowed = await gate({ kind: "view_image", summary: args.path, mutation: false });
    result = allowed
      ? await viewImage({ cwd, filePath: args.path })
      : makeSkippedResult("view_image", `Skipped image: ${args.path}`, { path: args.path });
  } else if (name === "ask_image") {
    const summary = `${args.path}: ${`${args.prompt ?? ""}`.slice(0, 60)}`;
    const allowed = await gate({ kind: "ask_image", summary, mutation: false });
    result = allowed
      ? await askImage({ cwd, filePath: args.path, prompt: args.prompt, settings })
      : makeSkippedResult("ask_image", `Skipped image question: ${args.path}`, { path: args.path });
  } else if (name === "search_files") {
    const allowed = await gate({ kind: "search_files", summary: args.query, mutation: false });
    result = allowed
      ? await searchFiles({ cwd, query: args.query, dirPath: args.dirPath ?? ".", maxResults: args.maxResults ?? 50 })
      : makeSkippedResult("search_files", `Skipped search for: ${args.query}`, { query: args.query });
  } else if (name === "Glob") {
    const allowed = await gate({ kind: "search_files", summary: args.pattern, mutation: false });
    result = allowed
      ? await runGlob({ cwd, pattern: args.pattern, dirPath: args.dirPath ?? ".", maxResults: args.maxResults ?? 1000 })
      : makeSkippedResult("search_files", `Skipped glob: ${args.pattern}`, { pattern: args.pattern });
  } else if (name === "Grep") {
    const allowed = await gate({ kind: "search_files", summary: args.pattern, mutation: false });
    result = allowed
      ? await runGrep({
          cwd,
          pattern: args.pattern,
          dirPath: args.dirPath ?? ".",
          glob: args.glob,
          maxResults: args.maxResults ?? 200,
          contextLines: args.contextLines ?? 0,
          caseInsensitive: args.caseInsensitive === true
        })
      : makeSkippedResult("search_files", `Skipped grep: ${args.pattern}`, { pattern: args.pattern });
  } else if (name === "write_file") {
    const before = await readPriorContent(cwd, args.filePath);
    const editable = { content: args.content, filePath: args.filePath, before, after: args.content, operation: before == null ? "create" : "modify" };
    const allowed = await gate({ kind: "write_file", summary: args.filePath, mutation: true, payload: editable });
    result = allowed
      ? await writeTextFile({ cwd, filePath: args.filePath, content: editable.content })
      : makeSkippedResult("write_file", `Skipped writing: ${args.filePath}`, { path: args.filePath });
  } else if (name === "apply_patch") {
    const editable = { patch: args.patch };
    const allowed = await gate({ kind: "apply_patch", summary: "patch", mutation: true, payload: editable });
    result = allowed
      ? await applyUnifiedPatch({ cwd, patch: editable.patch })
      : makeSkippedResult("apply_patch", "Skipped patch application");
  } else if (name === "Edit") {
    const before = await readPriorContent(cwd, args.filePath);
    const after = before != null ? simulateEdit(before, args.oldString, args.newString, args.replaceAll === true) : null;
    const editable = {
      oldString: args.oldString,
      newString: args.newString,
      replaceAll: args.replaceAll === true,
      filePath: args.filePath,
      before,
      after,
      operation: "modify"
    };
    const allowed = await gate({ kind: "edit", summary: args.filePath, mutation: true, payload: editable });
    result = allowed
      ? await editFile({ cwd, filePath: args.filePath, oldString: editable.oldString, newString: editable.newString, replaceAll: editable.replaceAll === true })
      : makeSkippedResult("edit", `Skipped edit: ${args.filePath}`, { path: args.filePath });
  } else if (name === "run_shell") {
    const classification = classifyCommand(args.command);
    const shellMutation = classification.approvalRequired;
    const summary = `${args.command} (${classification.reasons.join(", ") || "safe"})`;
    const allowed = await gate({ kind: "run_shell", summary, mutation: shellMutation, payload: { classification } });
    if (!allowed) {
      result = {
        kind: "run_shell",
        summary: `Skipped shell: ${args.command}`,
        data: {
          command: args.command,
          skipped: true,
          classification,
          error: "User denied approval"
        }
      };
    } else {
      result = await shellRunner({
        cwd,
        command: args.command,
        timeoutMs: args.timeoutMs ?? settings?.tools?.shellTimeoutMs ?? 300000,
        runInBackground: args.runInBackground === true,
        settings,
        onProgress,
        signal,
        sessionId
      });
    }
  } else if (name === "shell_job") {
    // One management tool, four actions. Approval-gate kinds keep the legacy
    // per-action names (shell_status/shell_logs/shell_kill + new shell_wait)
    // so existing settings.permissions entries keep matching.
    const action = typeof args.action === "string" ? args.action : "";
    if (action === "status") {
      const allowed = await gate({ kind: "shell_status", summary: args.shellId ?? "", mutation: false });
      result = allowed
        ? await runShellStatus({ shellId: args.shellId })
        : makeSkippedResult("run_shell", `Skipped status: ${args.shellId}`, { tool: "shell_status", shellId: args.shellId });
    } else if (action === "logs") {
      const allowed = await gate({ kind: "shell_logs", summary: args.shellId ?? "", mutation: false });
      result = allowed
        ? await runShellLogs({ shellId: args.shellId, stream: args.stream, tail: args.tail })
        : makeSkippedResult("run_shell", `Skipped logs: ${args.shellId}`, { tool: "shell_logs", shellId: args.shellId });
    } else if (action === "wait") {
      const allowed = await gate({ kind: "shell_wait", summary: args.shellId ?? "", mutation: false });
      result = allowed
        ? await runShellWait({ shellId: args.shellId, waitMs: args.waitMs, onProgress, signal })
        : makeSkippedResult("run_shell", `Skipped wait: ${args.shellId}`, { tool: "shell_wait", shellId: args.shellId });
    } else if (action === "kill") {
      const allowed = await gate({ kind: "shell_kill", summary: args.shellId ?? "", mutation: true });
      result = allowed
        ? await runShellKill({ shellId: args.shellId, signal: args.signal, graceMs: args.graceMs })
        : makeSkippedResult("run_shell", `Skipped kill: ${args.shellId}`, { tool: "shell_kill", shellId: args.shellId });
    } else {
      result = {
        kind: "run_shell",
        summary: `shell_job: unknown action "${action}"`,
        data: { tool: "shell_job", error: `action must be one of status|logs|wait|kill, got "${action}"` }
      };
    }
  } else if (name === "agent_job") {
    // Issue #142: the management tool for BACKGROUND children (spawn_agent with
    // runInBackground:true). Same four-action shape as shell_job, and the same
    // gating discipline: status/wait/list are reads, kill is a per-call
    // mutation. `sessionId` scopes every action to the calling conversation's
    // own children (see agent-job.mjs).
    const action = typeof args.action === "string" ? args.action : "";
    if (action === "status") {
      const allowed = await gate({ kind: "agent_status", summary: args.jobId ?? "", mutation: false });
      result = allowed
        ? await runAgentJobStatus({ jobId: args.jobId, tail: args.tail, jobRegistry, sessionId })
        : makeSkippedResult("spawn_agent", `Skipped status: ${args.jobId}`, { tool: "agent_status", jobId: args.jobId });
      collectSettledChild(result);
    } else if (action === "wait") {
      const allowed = await gate({ kind: "agent_wait", summary: args.jobId ?? "", mutation: false });
      result = allowed
        ? await runAgentJobWait({ jobId: args.jobId, waitMs: args.waitMs, tail: args.tail, onProgress, signal, jobRegistry, sessionId })
        : makeSkippedResult("spawn_agent", `Skipped wait: ${args.jobId}`, { tool: "agent_wait", jobId: args.jobId });
      collectSettledChild(result);
    } else if (action === "kill") {
      const allowed = await gate({ kind: "agent_kill", summary: args.jobId ?? "", mutation: true });
      result = allowed
        ? await runAgentJobKill({ jobId: args.jobId, jobRegistry, sessionId })
        : makeSkippedResult("spawn_agent", `Skipped kill: ${args.jobId}`, { tool: "agent_kill", jobId: args.jobId });
    } else if (action === "list") {
      const allowed = await gate({ kind: "agent_list", summary: "child agent jobs", mutation: false });
      result = allowed
        ? await runAgentJobList({ jobRegistry, sessionId })
        : makeSkippedResult("spawn_agent", "Skipped list", { tool: "agent_list" });
    } else {
      result = {
        kind: "spawn_agent",
        summary: `agent_job: unknown action "${action}"`,
        data: { tool: "agent_job", error: `action must be one of status|wait|kill|list, got "${action}"` }
      };
    }
  } else if (name === "TodoWrite") {
    if (!todoStore) {
      result = {
        kind: "run_shell",
        summary: "TodoWrite skipped (no store wired)",
        data: { skipped: true, reason: "no-todo-store" }
      };
    } else {
      const todos = Array.isArray(args?.todos) ? args.todos : [];
      const stored = todoStore.set(todos);
      const summary = todoStore.summary();
      result = {
        kind: "run_shell",
        summary: `Updated ${stored.length} todos (${summary.inProgress} in progress, ${summary.pending} pending, ${summary.completed} completed)`,
        data: { todos: stored, summary }
      };
    }
  } else if (name === "WriteMemory") {
    const allowed = await gate({ kind: "write_memory", summary: args.name ?? "", mutation: true, payload: { name: args.name, type: args.type } });
    if (!allowed) {
      result = makeSkippedResult("write_file", "Skipped memory write", { name: args.name });
    } else {
      const written = await writeMemoryFile({
        homeDir: settings?.memory?.homeDir,
        name: args.name,
        description: args.description ?? "",
        type: args.type,
        body: args.body ?? ""
      });
      result = {
        kind: "write_file",
        summary: `${written.action === "create" ? "Created" : "Updated"} memory: ${args.name}`,
        data: { path: written.path, action: written.action, fileName: written.fileName }
      };
    }
  } else if (name === "ReadMemory") {
    const allowed = await gate({ kind: "read_file", summary: "memory index", mutation: false });
    if (!allowed) {
      result = makeSkippedResult("read_file", "Skipped memory read");
    } else {
      const index = await loadMemoryIndex({ homeDir: settings?.memory?.homeDir });
      const memories = (index?.memories ?? []).filter((entry) => !args?.type || entry.type === args.type);
      result = {
        kind: "read_file",
        summary: `Memory: ${memories.length} entries`,
        data: {
          path: index?.dir ?? "",
          bytes: memories.reduce((total, entry) => total + (entry.body?.length ?? 0), 0),
          entries: memories.map((entry) => ({
            file: entry.file,
            name: entry.name,
            description: entry.description,
            type: entry.type
          }))
        }
      };
    }
  } else if (name === "WebSearch") {
    const summary = `${args?.query ?? ""}`.slice(0, 80);
    const allowed = await gate({ kind: "web_search", summary, mutation: false, payload: { query: args?.query, maxResults: args?.maxResults } });
    if (!allowed) {
      result = makeSkippedResult("web_search", `Skipped web search: ${summary}`, { query: args?.query });
    } else {
      const safeFetchImpl = resolveFetch(fetchImpl, approvalRequester, settings, approvalMode);
      result = await webSearchRunner({
        query: args?.query,
        maxResults: args?.maxResults,
        settings,
        fetchImpl: safeFetchImpl
      });
    }
  } else if (name === "WebFetch") {
    const summary = `${args?.url ?? ""}`.slice(0, 80);
    const allowed = await gate({ kind: "web_fetch", summary, mutation: false, payload: { url: args?.url } });
    if (!allowed) {
      result = makeSkippedResult("web_fetch", `Skipped web fetch: ${summary}`, { url: args?.url });
    } else {
      const safeFetchImpl = resolveFetch(fetchImpl, approvalRequester, settings, approvalMode);
      result = await webFetchRunner({
        url: args?.url,
        maxBytes: args?.maxBytes,
        fetchImpl: safeFetchImpl,
        timeoutMs: settings?.tools?.webSearch?.timeoutMs
      });
    }
  } else if (name === "web_browser") {
    const summary = Array.isArray(args?.steps) ? `${args.steps.length} web step(s)` : "web browser action";
    const hasMutation = (Array.isArray(args?.steps) ? args.steps : []).some((step) => {
      try {
        return isWebBrowserMutationStep(step?.action);
      } catch {
        return false;
      }
    });
    const allowed = await gate({ kind: "browser_action", summary, mutation: hasMutation, payload: { steps: args?.steps } });
    if (!allowed) {
      result = makeSkippedResult("browser_action", `Skipped web browser action: ${summary}`);
    } else {
      result = await webBrowserActionRunner({ cwd, steps: args?.steps, settings });
    }
  } else if (name === "desktop_action") {
    const summary = Array.isArray(args?.steps) ? `${args.steps.length} desktop step(s)` : "desktop action";
    const hasMutation = (Array.isArray(args?.steps) ? args.steps : []).some((step) => {
      const action = `${step?.action ?? ""}`.toLowerCase();
      return ["mouse_move", "mouse_click", "click", "move", "type", "key", "press", "hotkey"].includes(action);
    });
    const allowed = await gate({ kind: "desktop_action", summary, mutation: hasMutation, payload: { steps: args?.steps } });
    if (!allowed) {
      result = makeSkippedResult("desktop_action", `Skipped desktop action: ${summary}`);
    } else {
      result = await desktopActionRunner({ cwd, steps: args?.steps });
    }
  } else if (name === "spawn_agent") {
    const allowed = await gate({ kind: "spawn_agent", summary: args.task ?? "", mutation: true });
    if (!allowed) {
      result = makeSkippedResult("spawn_agent", "Skipped child agent");
    } else if (!childAgentRunner) {
      throw new Error("spawn_agent is not available in this execution context");
    } else {
      // ADR 0029 P3: re-express spawn_agent as an `agent` kind delegated job. The
      // child runs DETACHED through the registry (unified lifecycle + progress
      // streaming + kill), but spawn_agent keeps its synchronous observable
      // contract by awaiting the first yield (run-to-completion — children are
      // interactive=false in P3). childAgentRunner stays the injection point; the
      // driver wraps it as the manager so concurrency/depth stay in child-agent.
      const registry = jobRegistry ?? getSharedJobRegistry();
      const driver = createAgentDriver({ childAgentManager: { run: (a) => childAgentRunner(a) } });
      const background = args.runInBackground === true;
      const task = typeof args.task === "string" ? args.task : "";
      const { jobId } = registry.spawnJob({
        kind: "agent",
        driver,
        spec: { task: args.task, childCwd: args.cwd ?? "." },
        // event-wake (issue #143): `wake: true` marks a job whose settle may
        // arrive with NOBODY listening, which is exactly what the wake
        // supervisor reacts to. A FOREGROUND spawn awaits its own yield below,
        // so it is deliberately unmarked — waking for it would deliver the same
        // child result a second time. `task` rides along because the settle
        // payload carries meta but not the spec, and a wake naming only an
        // opaque jobId is useless to the model.
        ...(sessionId
          ? { meta: { sessionId, ...(background ? { wake: true, task: truncateSummary(task, 200) } : {}) } }
          : {})
      });
      if (background) {
        // Issue #142: return the jobId WITHOUT awaiting the first yield, so the
        // caller can start several children that actually run concurrently (the
        // global semaphore in child-agent.mjs already queues past its ceiling).
        // Deliberately NO subscribeJob here: nothing would ever unsubscribe (the
        // dispatch returns immediately), so a progress tap would be a listener
        // leak on a process-wide registry. Liveness for a background child is
        // carried by `agent_job` action:"wait", which heartbeats while it blocks.
        result = {
          kind: "spawn_agent",
          summary: `Child agent started in background: ${truncateSummary(task, 60)}`,
          data: {
            jobId,
            status: "running",
            background: true,
            task,
            cwd: args.cwd ?? ".",
            note: `This child is running in the BACKGROUND. When it finishes you are woken automatically in a new turn with its result, so leaving it uncollected is NOT a failure — carry on with other work, or give your final answer. Call \`agent_job\` action:"wait" (jobId="${jobId}") only if you want to block here and have the result right now.`
          }
        };
      } else {
        const unsubscribe = registry.subscribeJob(jobId, (env) => {
          if (env?.type !== "event" || typeof onProgress !== "function") return;
          const e = env.data ?? {};
          const detail = e.type === "agent.progress"
            ? `child agent running (${e.runningSec ?? 0}s)`
            : e.type === "agent.started"
              ? `child agent started${e.task ? `: ${e.task}` : ""}`
              : `child agent: ${e.type ?? "activity"}`;
          try { onProgress({ detail }); } catch { /* best-effort */ }
        });
        let yld;
        try {
          yld = await registry.awaitJobYield(jobId);
        } finally {
          unsubscribe();
        }
        if (yld?.status === "failed") {
          // Preserve the prior contract: a child failure propagated as a throw
          // (surfacing as turn.failed), NOT a normal tool result.
          throw new Error(yld.error || "Child agent failed");
        }
        const childResult = yld?.result ?? {};
        const text = childResult.text ?? "";
        result = {
          kind: "spawn_agent",
          summary: text ? truncateSummary(text) : `Child agent exited (${childResult.exitCode ?? 0})`,
          data: { ...childResult, text }
        };
      }
    }
  } else if (name === "request_user_action") {
    // NOT an approval gate — a generic UIR round-trip. Resolves to whatever
    // JSON the surface (chat / Slack) collects from the user. When no surface
    // is wired (headless / no coordinator) it returns a skipped result so the
    // turn continues rather than hanging.
    const kind = typeof args?.kind === "string" ? args.kind : "input";
    if (typeof interactionRequester !== "function") {
      result = {
        kind: "interaction",
        summary: `No surface to request user action: ${kind}`,
        data: { kind, skipped: true, reason: "no-interaction-requester" }
      };
    } else {
      const blocking = args?.blocking !== false;
      const response = await interactionRequester({
        kind,
        summary: typeof args?.summary === "string" ? args.summary : "",
        spec: (args?.spec && typeof args.spec === "object") ? args.spec : undefined,
        blocking
      });
      // Deferred UIR: the requester recorded the request and returned
      // `{ deferred: true }` instead of waiting. This covers both run-loop
      // workers (§6 hearingReturnMode — resumed by `run loop resume`) and
      // info-gathering kinds on any interactive surface (issue #134 Phase A —
      // resumed automatically as a new turn when the user answers). Either way
      // the model must NOT keep working or self-answer — instruct it to END the
      // turn now so the deferred hand-off is clean.
      if (response && typeof response === "object" && response.deferred === true) {
        result = {
          kind: "interaction",
          summary: `User action requested (awaiting reply): ${kind}`,
          data: {
            kind,
            blocking: false,
            deferred: true,
            requestId: response.requestId ?? null,
            note: "Your request has been recorded and is awaiting the user's reply. Do NOT answer it yourself and do NOT call `task complete`. End your turn now with a brief note that you are waiting for the user — the conversation will resume automatically once the user responds."
          }
        };
      } else {
        result = {
          kind: "interaction",
          summary: `Requested user action: ${kind}`,
          data: { kind, blocking, response }
        };
      }
    }
  } else if (name === "load_tools") {
    // No approval gate: loading schemas is harmless. The session marks the
    // names as loaded via conversation.mjs#noteDeferredTools (which observes
    // every tool call, including this one); from the next round the full
    // schemas ride along in the tool list.
    const requested = Array.isArray(args?.names) ? args.names.filter((n) => typeof n === "string") : [];
    const loaded = requested.filter((n) => DEFERRED_TOOL_NAMES.has(n));
    const unknown = requested.filter((n) => !DEFERRED_TOOL_NAMES.has(n));
    result = {
      kind: "load_tools",
      summary: loaded.length > 0 ? `Loaded tools: ${loaded.join(", ")}` : "No deferred tools matched",
      data: {
        loaded,
        ...(unknown.length > 0 ? { unknown, hint: "Unknown names are ignored; see the load_tools description for the available list." } : {}),
        note: loaded.length > 0 ? "Full schemas are available from the next round." : undefined
      }
    };
  } else {
    throw new Error(`Unknown tool: ${name}`);
  }

  if (!isToolResult(result)) {
    throw new TypeError(`Tool "${name}" returned a non-ToolResult value`);
  }
  return result;
}

function truncateSummary(text, max = 80) {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= max ? single : `${single.slice(0, max - 3)}...`;
}

function resolveFetch(fetchImpl, approvalRequester, settings, approvalMode = settings?.approvalMode) {
  if (typeof fetchImpl === "function") return fetchImpl;
  if (typeof globalThis.fetch !== "function") {
    throw new Error("Network tools require a global fetch implementation");
  }
  return createSafeFetch({
    // Honor HTTP(S)_PROXY when present: Node's built-in fetch ignores it, so
    // network tools need the proxy-aware dispatcher in proxied environments.
    // Identity (globalThis.fetch) when no proxy env is present.
    fetchImpl: getProxyAwareFetch(),
    approvalRequester: approvalRequester
      ? (req) => approvalRequester({ ...req, approvalMode, permissions: settings?.permissions })
      : null
  });
}
