import { compactMessages, resolveTailStart } from "../session/compactor.mjs";
import { capText, messageText, SUMMARY_MAX_CHARS, toolNamesById } from "../session/compaction-content.mjs";
import { isContextOverflowError } from "../providers/context-overflow.mjs";
import { headTail, STALE_TOOL_RESULT_DEFAULTS } from "../providers/stale-tool-results.mjs";

const SUMMARIZER_PROMPT = `You are a context compactor. Given a conversation slice, produce a faithful summary in <= 1500 characters that preserves: user requests, decisions taken, identifiers, file names and paths, tool calls invoked, errors encountered. Carry forward any earlier summary in the slice. Do not invent facts. Do not include greetings. Output plain text only.`;

const FALLBACK_STRATEGY = "summarize-context";

// The model's context window is not known here. Start with a size every
// current large model accepts, and shrink when the provider says it is too big.
const TRANSCRIPT_MAX_CHARS = 200_000;
const TRANSCRIPT_MIN_CHARS = 8_000;

// Per-entry caps of the transcript handed to the summarizer.
const ENTRY_CHARS = { system: SUMMARY_MAX_CHARS, user: 8_000, assistant: 4_000 };
const ARGS_CHARS = 500;

/**
 * LLM-based compactor strategy. Replaces the compactable middle slice with a
 * model-generated summary. Falls back to the deterministic
 * `summarize-context` strategy when the provider rejects the request, the
 * response is empty, or no `runProviderImpl` is supplied.
 *
 * @param {{
 *   messages: Array<object>,
 *   keepLastMessages: number,
 *   strategy: "llm-summary",
 *   runProviderImpl?: Function,
 *   settings?: object,
 *   cwd?: string,
 *   now?: Date,
 *   dropToolResults?: boolean,
 *   fallbackStrategy?: string
 * }} input
 */
export async function compactMessagesLlm({
  messages,
  keepLastMessages = 10,
  runProviderImpl,
  settings = {},
  cwd = process.cwd(),
  now = new Date(),
  dropToolResults = false,
  fallbackStrategy = FALLBACK_STRATEGY
}) {
  // Build the deterministic fallback result, tagging it so callers can tell a
  // summary was produced without the model (and why). `fallbackStrategy` is the
  // strategy that actually ran, which the UI surfaces alongside the requested
  // "llm-summary".
  let usage;
  const fallback = (reason) => {
    const deterministic = compactMessages({
      messages,
      keepLastMessages,
      strategy: fallbackStrategy,
      dropToolResults,
      now
    });
    return {
      ...deterministic,
      usage,
      strategy: "llm-summary",
      llmFallback: true,
      fallbackStrategy: deterministic.strategy,
      fallbackReason: reason
    };
  };

  if (typeof runProviderImpl !== "function") {
    return fallback("no-provider");
  }

  const firstSystemCount = messages[0]?.role === "system" ? 1 : 0;
  const tailStart = resolveTailStart(messages, Math.max(1, keepLastMessages), firstSystemCount);
  const compactable = messages.slice(firstSystemCount, tailStart);
  if (compactable.length === 0) {
    return { compacted: false, messages, summary: "", removedMessages: 0, strategy: "llm-summary", keepLastMessages, llmFallback: false };
  }

  // Orthogonal toggle: keep verbose tool output out of the slice handed to the
  // summarizer (a token-cost lever). Tool call *names* still survive via the
  // assistant messages that scheduled them.
  const summarizable = dropToolResults
    ? compactable.filter((message) => message.role !== "tool")
    : compactable;
  let budget = TRANSCRIPT_MAX_CHARS;
  let summaryText;
  const summarizerSettings = withoutPromptCache(settings);
  for (;;) {
    const transcript = renderForSummary(summarizable, budget);
    try {
      const response = await runProviderImpl({
        settings: summarizerSettings,
        messages: [
          { role: "system", content: SUMMARIZER_PROMPT },
          { role: "user", content: `Compact the following conversation:\n\n${transcript}` }
        ],
        tools: [],
        cwd,
        stream: false
      });
      usage = response?.usage;
      summaryText = extractSummaryText(response);
      break;
    } catch (error) {
      if (!isContextOverflowError(error) || transcript.length <= TRANSCRIPT_MIN_CHARS) {
        return fallback(error?.message ?? "provider-error");
      }
      budget = Math.max(TRANSCRIPT_MIN_CHARS, Math.floor(transcript.length / 4));
    }
  }

  if (typeof summaryText !== "string" || summaryText.trim().length === 0) {
    return fallback("empty-summary");
  }
  const summary = capText(messageText({ content: summaryText.trim() }).text, SUMMARY_MAX_CHARS);

  const head = messages.slice(0, firstSystemCount);
  const tail = messages.slice(tailStart);
  const summaryEntry = {
    role: "system",
    content: summary,
    compacted: true,
    compactedAt: now.toISOString(),
    compactStrategy: "llm-summary",
    originalMessageCount: compactable.length
  };
  return {
    compacted: true,
    messages: [...head, summaryEntry, ...tail],
    usage,
    summary,
    removedMessages: compactable.length - 1,
    strategy: "llm-summary",
    keepLastMessages,
    llmFallback: false
  };
}

// The summary request is sent once and never read back, so writing it to the
// prompt cache would only add the write premium.
function withoutPromptCache(settings) {
  const id = settings?.defaultProvider;
  const provider = settings?.providers?.[id];
  if (!provider) return settings;
  return { ...settings, providers: { ...settings.providers, [id]: { ...provider, promptCaching: false } } };
}

/**
 * The transcript of the slice, never longer than `budget`. Entry caps halve
 * until it fits, so every message stays represented as long as possible.
 */
function renderForSummary(messages, budget) {
  const names = toolNamesById(messages);
  const entries = messages.map((message) => {
    const name = names.get(message.tool_call_id);
    return {
      role: message.role ?? "user",
      name,
      text: message.content == null ? "" : messageText(message, name).text,
      calls: message.tool_calls
    };
  });
  let transcript = "";
  for (let scale = 1; scale >= 1 / 16; scale /= 2) {
    transcript = entries.map((entry, index) => renderEntry(entry, index, scale)).join("\n\n");
    if (transcript.length <= budget) return transcript;
  }
  return capText(transcript, budget);
}

function renderEntry({ role, name, text, calls }, index, scale) {
  const limit = (chars) => Math.floor(chars * scale);
  if (calls?.length) {
    const rendered = calls.map((call) => {
      const args = messageText({ content: call.function?.arguments ?? call.args ?? "" }).text;
      return `${call.function?.name ?? call.name}(${capText(args, limit(ARGS_CHARS))})`;
    }).join("; ");
    const said = text ? `${capText(text, limit(ENTRY_CHARS.assistant))}\n` : "";
    return `[${index}] ${role}: ${said}tool calls: ${rendered}`;
  }
  if (role === "tool") {
    const { maxChars, headChars, tailChars } = STALE_TOOL_RESULT_DEFAULTS;
    let body = text;
    if (text.length > limit(maxChars)) {
      const { head, tail } = headTail(text, limit(headChars), limit(tailChars));
      body = `${head}\n…[${text.length - head.length - tail.length} chars omitted]…\n${tail}`;
    }
    return `[${index}] tool${name ? ` (${name})` : ""}: ${body}`;
  }
  return `[${index}] ${role}: ${capText(text, limit(ENTRY_CHARS[role] ?? ENTRY_CHARS.user))}`;
}

function extractSummaryText(response) {
  if (!response) return "";
  if (typeof response === "string") return response;
  if (typeof response.text === "string") return response.text;
  const message = response.message;
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) {
    return message.content
      .map((block) => (block?.kind === "text" || typeof block?.text === "string") ? block.text ?? "" : "")
      .join("");
  }
  return "";
}
