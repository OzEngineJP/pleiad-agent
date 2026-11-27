import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS } from "./default-settings.mjs";
import { mergeSettings } from "./merge-settings.mjs";

export function getUserSettingsPath(homeDir = os.homedir()) {
  return path.join(homeDir, ".pleiad-agent", "settings.json");
}

export function getWorkspaceSettingsPath(workspaceDir) {
  return path.join(workspaceDir, ".pleiad-agent", "settings.json");
}

export function settingsFromEnv(env = process.env) {
  const settings = {};
  if (env.PLEIAD_AGENT_PROVIDER) settings.defaultProvider = env.PLEIAD_AGENT_PROVIDER;
  if (env.PLEIAD_AGENT_APPROVAL_MODE) settings.approvalMode = env.PLEIAD_AGENT_APPROVAL_MODE;
  if (env.PLEIAD_AGENT_COMPATIBILITY_MODE) {
    settings.context = { compatibilityMode: env.PLEIAD_AGENT_COMPATIBILITY_MODE };
  }
  if (env.PLEIAD_AGENT_PROVIDER && env.PLEIAD_AGENT_PROVIDER_BASE_URL) {
    const id = env.PLEIAD_AGENT_PROVIDER;
    const provider = {
      type: env.PLEIAD_AGENT_PROVIDER_TYPE || id,
      baseUrl: env.PLEIAD_AGENT_PROVIDER_BASE_URL
    };
    if (env.PLEIAD_AGENT_MODEL) provider.defaultModel = env.PLEIAD_AGENT_MODEL;
    if (env.PLEIAD_AGENT_PROVIDER_API_KEY_ENV) provider.apiKeyEnv = env.PLEIAD_AGENT_PROVIDER_API_KEY_ENV;
    settings.providers = { [id]: provider };
  }
  return settings;
}

export function settingsFromCliOptions(options = {}) {
  const settings = {};
  if (options.provider) settings.defaultProvider = options.provider;
  if (options.approvalMode) settings.approvalMode = options.approvalMode;
  if (options.maxToolRounds != null) {
    settings.tools = { maxToolRounds: options.maxToolRounds };
  }
  if (options.compatibilityMode) {
    settings.context = { compatibilityMode: options.compatibilityMode };
  }
  return settings;
}

function resolveModelOverride({ env = {}, cliOptions = {}, workspaceSettings = null, mergedDefaultProvider = null } = {}) {
  if (cliOptions?.model) return cliOptions.model;
  // A workspace model can override the initial process environment.
  if (env?.PLEIAD_AGENT_MODEL) {
    const fromWorkspace = mergedDefaultProvider
      ? workspaceSettings?.providers?.[mergedDefaultProvider]?.defaultModel
      : null;
    if (typeof fromWorkspace === "string" && fromWorkspace.length > 0) return null;
    return env.PLEIAD_AGENT_MODEL;
  }
  return null;
}

function applyModelOverride(settings, modelOverride) {
  if (!modelOverride) return settings;
  const providerId = settings?.defaultProvider;
  if (!providerId) return settings;
  const providers = settings.providers ?? {};
  const target = providers[providerId];
  if (!target) return settings;
  return {
    ...settings,
    providers: {
      ...providers,
      [providerId]: { ...target, defaultModel: modelOverride }
    }
  };
}

export async function loadSettings({ cwd = process.cwd(), repoRoot = null, env = process.env, cliOptions = {}, homeDir = os.homedir() } = {}) {
  const workspaceDir = path.resolve(repoRoot ?? cwd);
  const userPath = getUserSettingsPath(homeDir);
  const workspacePath = getWorkspaceSettingsPath(workspaceDir);
  const sources = [
    { name: "default", path: null, settings: DEFAULT_SETTINGS },
    { name: "environment", path: null, settings: settingsFromEnv(env) },
    { name: "user", path: userPath, settings: stripNullPermissions(await readJsonIfExists(userPath)) },
    { name: "workspace", path: workspacePath, settings: stripNullPermissions(await readJsonIfExists(workspacePath)) },
    { name: "cli", path: null, settings: settingsFromCliOptions(cliOptions) }
  ];
  const merged = mergeSettings(...sources.map((source) => source.settings));
  const workspaceSource = sources.find((source) => source.name === "workspace");
  const modelOverride = resolveModelOverride({
    env,
    cliOptions,
    workspaceSettings: workspaceSource?.settings ?? null,
    mergedDefaultProvider: merged?.defaultProvider ?? null
  });
  const settings = applyModelOverride(merged, modelOverride);
  return {
    settings,
    sources: sources.map(({ name, path: sourcePath, settings: sourceSettings }) => ({
      name,
      path: sourcePath,
      loaded: sourceSettings != null,
      keys: sourceSettings && typeof sourceSettings === "object" ? Object.keys(sourceSettings) : []
    }))
  };
}

// `permissions: null` in a settings file would clobber the builtin
// deny/allow/ask defaults (mergeSettings lets null override an object), which
// silently disables the default deny rules (`rm -rf` 等). Dashboards have shipped
// files with the key explicitly nulled, so treat null as "no opinion" and let
// the defaults through. Disabling rules on purpose is still possible with an
// explicit object (e.g. `{ "deny": [] }`).
function stripNullPermissions(settings) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return settings;
  if (settings.permissions !== null) return settings;
  const { permissions: _omit, ...rest } = settings;
  return rest;
}

async function readJsonIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  const content = await readFile(filePath, "utf8");
  try {
    return JSON.parse(content);
  } catch (error) {
    error.message = `Failed to parse JSON settings at ${filePath}: ${error.message}`;
    throw error;
  }
}
