const DESTRUCTIVE_PATTERNS = [
  /\bsudo\b/i,
  /\brm\s+-/i,
  /\brmdir\b/i,
  /\bdel\s+(?:\/[a-z]*[fq][a-z]*\s*)+/i,
  /\bRemove-Item\b/i,
  /\bformat\b/i,
  /\bdiskpart\b/i,
  /\bdd\s+.*\bof=/i,
  /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  /\bgit\s+reset\b/i,
  /\bgit\s+clean\b/i,
  /\bgit\s+checkout\s+--\b/i,
  /\bgit\s+push\b.*\s-(?:-[^\s]*force|[a-z]*f[a-z]*)\b/i
];

const NETWORK_PATTERNS = [
  /\bcurl\b/i,
  /\bwget\b/i,
  /\bInvoke-WebRequest\b/i,
  /\bInvoke-RestMethod\b/i,
  /\bgit\s+push\b/i,
  /\bnc\b/i,
  /\bncat\b/i,
  /\bssh\b/i
];

const INSTALL_PATTERNS = [
  /\bnpm\s+(i|install)\b/i,
  /\bpnpm\s+(i|install)\b/i,
  /\byarn\s+(add|install)\b/i,
  /\bpip\s+install\b/i,
  /\bcargo\s+install\b/i,
  /\bchoco\s+install\b/i,
  /\bwinget\s+install\b/i,
  /\bbrew\s+install\b/i,
  /\bgo\s+install\b/i
];

export function classifyCommand(command) {
  const reasons = [];
  if (DESTRUCTIVE_PATTERNS.some((pattern) => pattern.test(command))) reasons.push("destructive");
  if (NETWORK_PATTERNS.some((pattern) => pattern.test(command))) reasons.push("network");
  if (INSTALL_PATTERNS.some((pattern) => pattern.test(command))) reasons.push("dependency-install");
  if (/[<>|]/.test(command) || /\$\(/.test(command) || /\bcmd(?:\.exe)?\s+\/c\b/i.test(command)) reasons.push("redirection");
  return {
    approvalRequired: reasons.length > 0,
    reasons: [...new Set(reasons)]
  };
}
