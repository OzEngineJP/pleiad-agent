import { describe, expect, it } from "vitest";
import { hasMutationToolResult, requiresFileMutation } from "../src/agent/intent.mjs";

describe("file mutation intent", () => {
  it("detects file creation requests", () => {
    expect(requiresFileMutation("temporaryに改修計画のmdを作成してください")).toBe(true);
    expect(requiresFileMutation("このリポジトリを説明してください")).toBe(false);
  });

  it("detects successful mutation tool results", () => {
    expect(hasMutationToolResult([
      { role: "tool", content: "{\"path\":\"temporary/plan.md\",\"bytes\":10}" }
    ])).toBe(true);
    expect(hasMutationToolResult([
      { role: "tool", content: "{\"skipped\":true,\"path\":\"temporary/plan.md\"}" }
    ])).toBe(false);
  });

});
