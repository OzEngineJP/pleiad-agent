import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

try {
  if (!process.env.CI && !process.env.GITHUB_ACTIONS) {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const inside = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    if (inside === "true" && fs.existsSync(path.join(root, ".githooks"))) {
      execFileSync("git", ["config", "core.hooksPath", ".githooks"], {
        cwd: root,
        stdio: ["ignore", "ignore", "ignore"]
      });
    }
  }
} catch (error) {
  void error;
}
