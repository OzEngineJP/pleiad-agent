import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentSession } from "../src/agent/conversation.mjs";
import { EventBus } from "../src/core/events/bus.mjs";

const tempDirs = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop(), { recursive: true, force: true, maxRetries: 5 });
  }
});

async function makeWorkspace() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pleiad-agent-truncation-"));
  tempDirs.push(dir);
  return dir;
}

function testSettings() {
  return {
    defaultProvider: "test-cli",
    providers: {
      "test-cli": {
        type: "cli-agent",
        command: process.execPath,
        args: ["-e", ""],
        stdinMode: "none"
      }
    },
    session: { enabled: false },
    memory: { homeDir: path.join(os.tmpdir(), "pleiad-agent-no-memory") },
    context: {
      compatibilityMode: "claude",
      instructionScanners: [{
        id: "claude-md",
        type: "instruction-file",
        filenames: ["CLAUDE.md"],
        walk: "current-only",
        compatibility: "claude",
        activeInModes: ["claude"],
        enabled: true
      }],
      skillScanners: []
    }
  };
}

describe("instruction truncation recording", () => {
  it("records path and character counts on session.created without the instruction body", async () => {
    const cwd = await makeWorkspace();
    const sentinel = "TRUNCATED_TAIL_MARKER";
    const content = `${"x".repeat(6000)}\n${sentinel}`;
    await writeFile(path.join(cwd, "CLAUDE.md"), content, "utf8");
    const events = new EventBus();
    const collected = [];
    events.on("*", (event) => collected.push(event));

    await new AgentSession({ settings: testSettings(), cwd, events, wake: false }).initialize();

    const created = collected.find((event) => event.type === "session.created");
    expect(created?.instructionTruncations).toEqual([{
      path: path.join(cwd, "CLAUDE.md"),
      originalChars: content.length,
      maxChars: 6000
    }]);
    expect(JSON.stringify(created.instructionTruncations)).not.toContain(sentinel);
  });
});
