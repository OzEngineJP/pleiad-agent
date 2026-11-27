import { describe, expect, it } from "vitest";
import { classifyCommand } from "../src/safety/command-classifier.mjs";

describe("classifyCommand", () => {
  it("marks destructive commands as approval-required", () => {
    const result = classifyCommand("git reset --hard HEAD");
    expect(result.approvalRequired).toBe(true);
    expect(result.reasons).toContain("destructive");
  });

  it("allows simple read-only commands", () => {
    const result = classifyCommand("git status --short");
    expect(result.approvalRequired).toBe(false);
    expect(result.reasons).toEqual([]);
  });

  it("marks force push as destructive and networked", () => {
    const result = classifyCommand("git push --force origin main");
    expect(result.approvalRequired).toBe(true);
    expect(result.reasons).toContain("destructive");
    expect(result.reasons).toContain("network");
  });

  it("marks pipes and cmd shells as redirection", () => {
    expect(classifyCommand("git status | Out-String").reasons).toContain("redirection");
    expect(classifyCommand("cmd /c del file.txt").reasons).toContain("redirection");
  });

  it("marks platform package installers as dependency installs", () => {
    const result = classifyCommand("winget install Git.Git");
    expect(result.approvalRequired).toBe(true);
    expect(result.reasons).toContain("dependency-install");
  });

});
