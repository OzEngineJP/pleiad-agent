import path from "node:path";
import { listFiles } from "../tools/filesystem.mjs";
import { createMessage } from "../core/types/message.mjs";
import { formatMemoryForPrompt } from "../memory/retriever.mjs";
import { DEFAULT_INSTRUCTION_MAX_CHARS } from "../context/scanner-config.mjs";

const RULES_SECTION_HEADER = "## Rules";
const RULES_USAGE_NOTE =
  "These are forced, high-priority operating rules for every session. Follow them.";
const PROJECT_CONTEXT_SECTION_HEADER_NAME = "## Project Context";
const ROOT_ENTRIES_SECTION_HEADER = "## Root Entries";
const INSTRUCTIONS_SECTION_HEADER = "## Instructions";
const SKILLS_SECTION_HEADER = "## Available Skills";
const MEMORY_SECTION_HEADER = "## Memory";

/**
 * The complete set of top-level (`## `) section headers buildSystemPrompt may
 * emit. Section-swap helpers (refreshSystemMessageRules / *Skills) MUST bound a
 * replaced section by the next KNOWN header from this set, never a generic
 * `\n\n## ` scan: rule/skill BODIES are user-authored markdown that routinely
 * contain their own level-2 `## ` headers, and a generic scan would mistake an
 * embedded body header for the next section boundary — preserving stale body
 * content past the real section end (and orphaning the rest of the prompt).
 */
const KNOWN_SECTION_HEADERS = [
  RULES_SECTION_HEADER,
  PROJECT_CONTEXT_SECTION_HEADER_NAME,
  ROOT_ENTRIES_SECTION_HEADER,
  INSTRUCTIONS_SECTION_HEADER,
  SKILLS_SECTION_HEADER,
  MEMORY_SECTION_HEADER,
];

/**
 * Find the byte offset of the next KNOWN section boundary at/after `start`.
 * A boundary is the `\n\n` separator immediately preceding one of
 * KNOWN_SECTION_HEADERS (so the returned offset points at the `\n\n`, matching
 * the legacy `indexOf("\n\n## ")` contract). Returns -1 when none follows,
 * meaning the swapped section is the last one in the prompt. Unlike a generic
 * `\n\n## ` scan this skips `## ` headers embedded inside section bodies.
 */
function findNextSectionBoundary(text, start) {
  let best = -1;
  for (const header of KNOWN_SECTION_HEADERS) {
    const idx = text.indexOf(`\n\n${header}`, start);
    if (idx !== -1 && (best === -1 || idx < best)) best = idx;
  }
  return best;
}
const SKILLS_USAGE_NOTE =
  "Skills are reusable instruction documents discovered in this workspace. "
  + "Before starting work, check this list: if a skill is relevant to the current task, "
  + "read its SKILL.md with read_file first and follow its instructions.";
const MAX_SKILLS = 40;
const MAX_DESCRIPTION_LENGTH = 200;

export async function buildSystemMessage({ cwd, context, sessionId, memorySnapshot = null, onInstructionTruncated = null }) {
  const listResult = await listFiles({ cwd, dirPath: "." }).catch(() => null);
  const rootEntries = Array.isArray(listResult?.data) ? listResult.data : [];
  return createMessage({
    role: "system",
    sessionId,
    content: [{
      kind: "text",
      text: buildSystemPrompt({ cwd, context, rootEntries, memorySnapshot, onInstructionTruncated })
    }]
  });
}

function buildSystemPrompt({ cwd, context, rootEntries, memorySnapshot, onInstructionTruncated }) {
  const instructionMaxChars = normalizeInstructionMaxChars(context.instructionMaxChars);
  const instructionBlocks = context.instructions
    .slice(0, 8)
    .map((item) => {
      if (item.content.length > instructionMaxChars) {
        onInstructionTruncated?.({
          path: item.path,
          originalChars: item.content.length,
          maxChars: instructionMaxChars
        });
      }
      return `### ${item.compatibility}: ${item.path}\n${truncate(item.content, instructionMaxChars)}`;
    })
    .join("\n\n");
  const rootList = rootEntries
    .slice(0, 80)
    .map((entry) => `- ${entry.type}: ${entry.name}`)
    .join("\n");
  const memorySection = formatMemoryForPrompt(memorySnapshot);

  const parts = [
    `You are pleiad-agent, a local coding agent.
Work inside this workspace: ${cwd}
Compatibility mode: ${context.compatibilityMode}

Use the available file tools to inspect the repository before answering repository-specific questions.
Do not claim you inspected files unless you used tools or the file content is included in this prompt.
When the user asks you to create, write, save, update, edit, or generate a file, you must call write_file, apply_patch, or Edit before giving the final answer.
Do not end a turn with phrases like "I will create it" or "I will write it" unless the relevant file tool call has already succeeded.
If you need to create a new file, use write_file with the complete file content.
Ask clarifying questions in plain text. Use request_user_action only when the client supports structured input.
Keep answers concise and concrete.`
  ];
  // Forced, high-priority "all-sessions" Rules go FIRST (after the base agent
  // instructions, before Project Context / env / Instructions / Skills) so the
  // model treats them as overriding operating rules. Omitted when empty.
  const rulesSection = renderRulesSection(context.rules);
  if (rulesSection) parts.push(rulesSection);
  parts.push(
    `## Root Entries\n${rootList || "(none)"}`,
    `## Instructions\n${instructionBlocks || "(no instruction files discovered for this compatibility mode)"}`,
    renderSkillsSection(context.skills)
  );
  if (memorySection.length > 0) parts.push(memorySection);
  return parts.join("\n\n") + "\n";
}

export function renderRulesSection(rules) {
  const bodies = (Array.isArray(rules) ? rules : [])
    .map((body) => String(body ?? "").trim())
    .filter(Boolean);
  if (bodies.length === 0) return null;
  return `${RULES_SECTION_HEADER}\n${RULES_USAGE_NOTE}\n\n${bodies.join("\n\n---\n\n")}`;
}

/**
 * Replace the "## Rules" section inside an existing system message on resume so
 * rule edits reach resumed chat sessions (parallels refreshSystemMessageSkills).
 * Returns true when the section was found and replaced. When the resolved rules
 * are now empty the section body collapses to the header-less marker via
 * renderRulesSection returning null — in that case we leave the (stale) section
 * out by removing it; a missing prior section means there is nothing to swap.
 */
export function refreshSystemMessageRules(message, rules) {
  if (!message || message.role !== "system" || !Array.isArray(message.content)) return false;
  const block = message.content.find((part) => part?.kind === "text" && typeof part.text === "string");
  if (!block) return false;
  const marker = `\n\n${RULES_SECTION_HEADER}\n`;
  const markerIndex = block.text.indexOf(marker);
  if (markerIndex === -1) return false;
  const start = markerIndex + 2; // keep the leading section separator
  // Bound the section by the next KNOWN header, not a generic `\n\n## ` scan:
  // rule bodies routinely embed their own `## ` headers, and a generic scan
  // would stop at the first embedded header and leave the stale OLD body tail
  // past it preserved (or, on removal, orphan everything after it).
  const nextSection = findNextSectionBoundary(block.text, start);
  const tail = nextSection === -1
    ? (block.text.endsWith("\n") ? "\n" : "")
    : block.text.slice(nextSection);
  const rendered = renderRulesSection(rules);
  if (rendered) {
    block.text = block.text.slice(0, start) + rendered + tail;
  } else {
    // No rules anymore — drop the whole section including its leading `\n\n`
    // separator (markerIndex points at it). `tail` already begins with the next
    // section's own `\n\n` (or the trailing newline when Rules was last).
    block.text = block.text.slice(0, markerIndex) + tail;
  }
  return true;
}

/**
 * Render the "## Available Skills" system-prompt section as a usable index:
 * one line per skill with name, single-line description, and the SKILL.md
 * path, plus an instruction to read the relevant SKILL.md before working
 * (progressive disclosure — skill bodies are never injected here).
 */
export function renderSkillsSection(skills) {
  const items = (skills ?? [])
    .slice(0, MAX_SKILLS)
    .map((item) => {
      const name = item.name || path.basename(path.dirname(item.path));
      const description = firstLine(item.description);
      const label = description ? `${name}: ${description}` : name;
      return `- ${label} (${item.path})`;
    })
    .join("\n");
  if (!items) return `${SKILLS_SECTION_HEADER}\n(no skills discovered)`;
  return `${SKILLS_SECTION_HEADER}\n${SKILLS_USAGE_NOTE}\n${items}`;
}

/**
 * Replace the "## Available Skills" section inside an existing system
 * message (used on session resume so the skills index reflects the current
 * workspace instead of the one captured at session creation).
 * Returns true when the section was found and replaced.
 */
export function refreshSystemMessageSkills(message, skills) {
  if (!message || message.role !== "system" || !Array.isArray(message.content)) return false;
  const block = message.content.find((part) => part?.kind === "text" && typeof part.text === "string");
  if (!block) return false;
  const marker = `\n\n${SKILLS_SECTION_HEADER}\n`;
  const markerIndex = block.text.lastIndexOf(marker);
  if (markerIndex === -1) return false;
  const start = markerIndex + 2; // keep the leading section separator
  // Bound by the next KNOWN header (see findNextSectionBoundary): consistent
  // with refreshSystemMessageRules and resilient to `## ` headers that could
  // appear after this section.
  const nextSection = findNextSectionBoundary(block.text, start);
  const tail = nextSection === -1
    ? (block.text.endsWith("\n") ? "\n" : "")
    : block.text.slice(nextSection);
  block.text = block.text.slice(0, start) + renderSkillsSection(skills) + tail;
  return true;
}

function firstLine(value) {
  const line = String(value ?? "").split("\n")[0].trim();
  if (line.length <= MAX_DESCRIPTION_LENGTH) return line;
  return `${line.slice(0, MAX_DESCRIPTION_LENGTH)}...`;
}

function normalizeInstructionMaxChars(value) {
  return Number.isInteger(value) && value >= 1 ? value : DEFAULT_INSTRUCTION_MAX_CHARS;
}

function truncate(value, maxLength) {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength)}\n...[truncated]`;
}
