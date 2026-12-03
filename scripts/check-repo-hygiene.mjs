import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" })
  .split(/\r?\n/)
  .filter(Boolean)
  .map((file) => file.replaceAll("\\", "/"));
const fileSet = new Set(files);
const errors = [];

const allowedMarkdown = new Set([
  ".github/PULL_REQUEST_TEMPLATE.md",
  "AGENTS.md",
  "CODE_OF_CONDUCT.md",
  "CONTRIBUTING.md",
  "README.md",
  "SECURITY.md",
  "docs/host-contract.md",
  "docs/stdio.md"
]);
const generatedDirNames = new Set([
  ".cache",
  ".playwright-cli",
  ".pleiad-agent",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "playwright-report",
  "temporary",
  "test-results"
]);
const artifactSuffixes = [
  ".tar.gz",
  ".bmp",
  ".gif",
  ".ico",
  ".jpeg",
  ".jpg",
  ".log",
  ".pdf",
  ".png",
  ".svg",
  ".tar",
  ".tgz",
  ".webp",
  ".zip"
];
const allowedArtifacts = new Set();

function isAllowedMarkdown(file) {
  return allowedMarkdown.has(file) || /^docs\/adr\/[^/]+\.md$/.test(file);
}

function trackedPathExists(candidate) {
  if (fileSet.has(candidate)) return true;
  const prefix = candidate.endsWith("/") ? candidate : `${candidate}/`;
  return files.some((file) => file.startsWith(prefix));
}

function stripFencedCode(text) {
  return text.replace(/^```[\s\S]*?^```/gm, "");
}

function decodeLinkTarget(target) {
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}

function checkTrackedPaths() {
  for (const file of files) {
    const lower = file.toLowerCase();
    if (lower.endsWith(".md") && !isAllowedMarkdown(file)) {
      errors.push(`${file}: Markdown document is not in the allowed document list`);
    }
    const segments = lower.split("/");
    if (segments.some((segment) => generatedDirNames.has(segment))) {
      errors.push(`${file}: generated or local-only directory must not be tracked`);
    }
    if (!allowedArtifacts.has(file) && artifactSuffixes.some((suffix) => lower.endsWith(suffix))) {
      errors.push(`${file}: generated artifact, log, image, or archive must not be tracked; reviewed source assets need an explicit allowedArtifacts entry`);
    }
  }
}

function checkMarkdownLinks() {
  let checked = 0;
  const linkPattern = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const file of files.filter((name) => name.endsWith(".md") && isAllowedMarkdown(name))) {
    const text = stripFencedCode(fs.readFileSync(path.join(root, file), "utf8"));
    for (const match of text.matchAll(linkPattern)) {
      let target = match[1].trim();
      if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);
      if (!target || target.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      target = decodeLinkTarget(target.split("#")[0].split("?")[0]);
      if (!target) continue;
      const base = file.startsWith(".github/") ? "." : path.posix.dirname(file);
      const candidate = target.startsWith("/")
        ? target.slice(1)
        : path.posix.normalize(path.posix.join(base, target));
      checked += 1;
      if (candidate === ".." || candidate.startsWith("../") || !trackedPathExists(candidate)) {
        errors.push(`${file}: relative link target does not exist: ${target}`);
      }
    }
  }
  return checked;
}

function checkTemplateReferences() {
  let checked = 0;
  const referencePattern = /`((?:docs|src|tests|scripts)\/[^`\s]+)`/g;
  const templates = files.filter((file) => file.startsWith(".github/") && /\.(?:md|ya?ml)$/.test(file));
  for (const file of templates) {
    const text = stripFencedCode(fs.readFileSync(path.join(root, file), "utf8"));
    for (const match of text.matchAll(referencePattern)) {
      const target = match[1].replace(/[.,;:]+$/, "");
      if (/[<>]/.test(target)) continue;
      checked += 1;
      if (!trackedPathExists(target)) {
        errors.push(`${file}: template reference target does not exist: ${target}`);
      }
    }
  }
  return checked;
}

checkTrackedPaths();
const linkCount = checkMarkdownLinks();
const templateReferenceCount = checkTemplateReferences();

if (errors.length > 0) {
  console.error(`Repository hygiene check failed:\n${errors.map((error) => ` - ${error}`).join("\n")}`);
  process.exit(1);
}

console.log(`Repository hygiene check passed (${files.length} tracked files, ${linkCount} relative links, ${templateReferenceCount} template references).`);
