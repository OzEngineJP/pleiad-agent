import { scanInstructions } from "./instruction-scanner.mjs";
import { scanSkills } from "./skill-scanner.mjs";
import { DEFAULT_INSTRUCTION_MAX_CHARS } from "./scanner-config.mjs";

export async function resolveContext({ cwd = process.cwd(), settings, env = process.env }) {
  const [instructions, skills] = await Promise.all([
    scanInstructions({ cwd, settings }),
    scanSkills({ cwd, settings })
  ]);
  return {
    compatibilityMode: settings.context?.compatibilityMode ?? "claude",
    instructionMaxChars: settings.context?.instructionMaxChars ?? DEFAULT_INSTRUCTION_MAX_CHARS,
    instructions,
    skills,
    rules: resolveSessionRules(settings, env)
  };
}

/**
 * Select all-session rules from settings. Use the rules for the current
 * project when present, or the shared rules otherwise.
 */
export function resolveSessionRules(settings, env = process.env) {
  const buckets = settings?.rules ?? {};
  const project = String(env?.PLEIAD_AGENT_SESSION_PROJECT ?? "").trim();
  const projectBucket = project ? buckets.projects?.[project] : null;
  const selected = Array.isArray(projectBucket)
    ? projectBucket
    : (Array.isArray(buckets.all) ? buckets.all : []);
  return selected.filter((body) => typeof body === "string" && body.trim().length > 0);
}
