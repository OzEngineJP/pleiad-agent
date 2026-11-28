import { execFile } from "node:child_process";
import path from "node:path";

export function openChatGptBrowser(url) {
  return new Promise((resolve, reject) => {
    const windows = process.platform === "win32";
    const binary = windows
      ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      : process.platform === "darwin" ? "open" : "xdg-open";
    const args = windows
      ? ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; Start-Process -FilePath ([Console]::In.ReadToEnd()) -WindowStyle Hidden"]
      : [url];
    const child = execFile(binary, args, { windowsHide: true, timeout: 10000 }, error => {
      if (error) reject(new Error("Could not open the ChatGPT sign-in page in your browser."));
      else resolve();
    });
    child.stdin.on("error", () => {});
    child.stdin.end(windows ? url : undefined);
  });
}
