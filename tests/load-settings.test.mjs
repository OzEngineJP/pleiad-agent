import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadSettings, settingsFromEnv } from "../src/config/load-settings.mjs";

let tempDirs = [];

afterEach(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs = [];
});

describe("loadSettings", () => {
  it("prefers workspace settings over user settings (per-provider model)", async () => {
    const homeDir = await makeTempDir();
    const cwd = await makeTempDir();
    await writeSettings(homeDir, ".pleiad-agent/settings.json", {
      providers: { "openai-main": { defaultModel: "user-model" } },
      context: { compatibilityMode: "codex" }
    });
    await writeSettings(cwd, ".pleiad-agent/settings.json", {
      providers: { "openai-main": { defaultModel: "workspace-model" } }
    });

    const { settings } = await loadSettings({ cwd, homeDir, env: {} });

    expect(settings.providers["openai-main"].defaultModel).toBe("workspace-model");
    expect(settings.context.compatibilityMode).toBe("codex");
  });

  it("permissions: null in a settings file does NOT clobber the builtin deny defaults", async () => {
    const homeDir = await makeTempDir();
    const cwd = await makeTempDir();
    // Dashboards have shipped settings.json with `permissions` explicitly
    // nulled — treated as "no opinion", so the default deny rules stay live.
    await writeSettings(cwd, ".pleiad-agent/settings.json", {
      approvalMode: "full-auto",
      permissions: null
    });

    const { settings } = await loadSettings({ cwd, homeDir, env: {} });

    expect(settings.approvalMode).toBe("full-auto");
    expect(settings.permissions?.deny).toContain("run_shell:rm -rf *");
  });

  it("an explicit permissions object still overrides the defaults", async () => {
    const homeDir = await makeTempDir();
    const cwd = await makeTempDir();
    await writeSettings(cwd, ".pleiad-agent/settings.json", {
      permissions: { deny: [] }
    });

    const { settings } = await loadSettings({ cwd, homeDir, env: {} });

    expect(settings.permissions.deny).toEqual([]);
  });

  it("CLI --model overrides the active provider's defaultModel", async () => {
    const cwd = await makeTempDir();
    await writeSettings(cwd, ".pleiad-agent/settings.json", {
      providers: { "openai-main": { defaultModel: "workspace-model" } }
    });

    const { settings } = await loadSettings({
      cwd,
      homeDir: await makeTempDir(),
      env: {},
      cliOptions: { model: "cli-model" }
    });

    expect(settings.providers["openai-main"].defaultModel).toBe("cli-model");
  });

  it("PLEIAD_AGENT_MODEL overrides the active provider's defaultModel", async () => {
    const cwd = await makeTempDir();
    const { settings } = await loadSettings({
      cwd,
      homeDir: await makeTempDir(),
      env: { PLEIAD_AGENT_MODEL: "env-model" }
    });

    expect(settings.providers["openai-main"].defaultModel).toBe("env-model");
  });

  it("workspace settings defaultModel beats PLEIAD_AGENT_MODEL (issue #30 hot-reload)", async () => {
    const cwd = await makeTempDir();
    await writeSettings(cwd, ".pleiad-agent/settings.json", {
      defaultProvider: "anthropic",
      providers: { "anthropic": { type: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY", baseUrl: "http://localhost:9090", defaultModel: "snapshot-model" } }
    });

    const { settings } = await loadSettings({
      cwd,
      homeDir: await makeTempDir(),
      env: {
        PLEIAD_AGENT_PROVIDER: "anthropic",
        PLEIAD_AGENT_PROVIDER_BASE_URL: "http://localhost:9090",
        PLEIAD_AGENT_MODEL: "frozen-env-model"
      }
    });

    expect(settings.providers["anthropic"].defaultModel).toBe("snapshot-model");
  });

  it("PLEIAD_AGENT_MODEL still applies when the workspace file does not pin a model", async () => {
    const cwd = await makeTempDir();
    await writeSettings(cwd, ".pleiad-agent/settings.json", {
      approvalMode: "full-auto"
    });

    const { settings } = await loadSettings({
      cwd,
      homeDir: await makeTempDir(),
      env: { PLEIAD_AGENT_MODEL: "env-model" }
    });

    expect(settings.providers["openai-main"].defaultModel).toBe("env-model");
  });

  it("CLI --model beats a workspace defaultModel and env", async () => {
    const cwd = await makeTempDir();
    await writeSettings(cwd, ".pleiad-agent/settings.json", {
      defaultProvider: "openai-main",
      providers: { "openai-main": { defaultModel: "snapshot-model" } }
    });

    const { settings } = await loadSettings({
      cwd,
      homeDir: await makeTempDir(),
      env: { PLEIAD_AGENT_MODEL: "env-model" },
      cliOptions: { model: "cli-model" }
    });

    expect(settings.providers["openai-main"].defaultModel).toBe("cli-model");
  });

  it("CLI --model wins over env when both are set", async () => {
    const cwd = await makeTempDir();
    const { settings } = await loadSettings({
      cwd,
      homeDir: await makeTempDir(),
      env: { PLEIAD_AGENT_MODEL: "env-model" },
      cliOptions: { model: "cli-model" }
    });

    expect(settings.providers["openai-main"].defaultModel).toBe("cli-model");
  });

  it("loads CLI max tool rounds override", async () => {
    const { settings } = await loadSettings({
      cwd: await makeTempDir(),
      homeDir: await makeTempDir(),
      env: {},
      cliOptions: { maxToolRounds: 0 }
    });

    expect(settings.tools.maxToolRounds).toBe(0);
  });

  it("model override is a no-op when defaultProvider has no provider entry", async () => {
    const cwd = await makeTempDir();
    await writeSettings(cwd, ".pleiad-agent/settings.json", {
      defaultProvider: "ghost",
      providers: { "openai-main": { defaultModel: "ws-model" } }
    });

    const { settings } = await loadSettings({
      cwd,
      homeDir: await makeTempDir(),
      env: {},
      cliOptions: { model: "ignored" }
    });

    expect(settings.defaultProvider).toBe("ghost");
    expect(settings.providers["openai-main"].defaultModel).toBe("ws-model");
    expect(settings.providers.ghost).toBeUndefined();
  });

  it("settingsFromEnv leaves providers untouched when PLEIAD_AGENT_PROVIDER_BASE_URL is absent", () => {
    const s = settingsFromEnv({ PLEIAD_AGENT_PROVIDER: "openai-main" });
    expect(s.defaultProvider).toBe("openai-main");
    expect(s.providers).toBeUndefined();
  });
});

async function makeTempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pleiad-agent-"));
  tempDirs.push(dir);
  return dir;
}

async function writeSettings(root, relativePath, content) {
  const filePath = path.join(root, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(content), "utf8");
}
