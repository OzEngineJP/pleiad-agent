import { chatGptSession, LEGACY_LOGIN_MESSAGE } from "./chatgpt-session.mjs";
import { openChatGptBrowser } from "./open-browser.mjs";
import { listChatGptModels } from "../providers/chatgpt-api.mjs";
import { deleteAuthProfile, readAuthProfile } from "./token-store.mjs";

const HELP = `Usage:
  pleiad-agent auth login [--profile <registration-id>] [--consent]
  pleiad-agent auth status
  pleiad-agent auth models [--profile <registration-id>]
  pleiad-agent auth logout <registration-id>
  pleiad-agent auth resume-usage <registration-id>
`;

export async function handleAuthCommand({ positional: [command, arg], options, cwd }) {
  switch (command) {
    case undefined:
    case "help":
    case "-h":
    case "--help":
      process.stdout.write(HELP);
      return;
    case "login": {
      if (arg === "codex" || arg === "openai-codex") throw new Error(LEGACY_LOGIN_MESSAGE);
      if (arg) throw new Error(HELP);
      process.stdout.write("Opening ChatGPT sign-in in your browser.\n");
      const account = await chatGptSession.login({
        id: options.profile, consent: options.consent, openBrowser: openChatGptBrowser
      });
      process.stdout.write(account.planEnabled
        ? "Signed in. Pleiad Agent will use your ChatGPT plan when you select this connection.\n"
        : "Signed in. Enable ChatGPT plan usage to use this connection.\n");
      process.stdout.write(`Registration: ${account.id}\n`);
      return;
    }
    case "status": {
      const status = await chatGptSession.status({ cwd });
      if (status.legacy) process.stdout.write(LEGACY_LOGIN_MESSAGE + "\n");
      process.stdout.write(JSON.stringify(status, null, 2) + "\n");
      return;
    }
    case "models":
      process.stdout.write(JSON.stringify(await listChatGptModels({ id: options.profile }), null, 2) + "\n");
      return;
    case "logout": {
      if (!arg) throw new Error(HELP);
      const { revoked } = await chatGptSession.logout(arg);
      const prior = await readAuthProfile(arg, { cwd });
      if (prior?.provider === "openai-codex") await deleteAuthProfile(arg, { cwd });
      process.stdout.write(revoked ? "Signed out locally.\n"
        : "Signed out locally. Remote revocation could not be confirmed. Disconnect Pleiad Agent in ChatGPT settings.\n");
      return;
    }
    case "resume-usage":
      if (!arg) throw new Error(HELP);
      await chatGptSession.resumeUsage(arg);
      return;
    default:
      throw new Error(HELP);
  }
}
