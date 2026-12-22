import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { readAuthProfilesStore, updateAuthProfile } from "./token-store.mjs";
import { assertLocal, authorize, DIRECT_SCOPE, refresh, revoke } from "./oauth/openai-chatgpt.mjs";

export const LEGACY_LOGIN_MESSAGE = "The former Codex login for Pleiad Agent has been removed. Sign in with ChatGPT again.";
const PROVIDER = "openai-chatgpt";
const USAGE_LIMIT = "subscription_sharing_usage_limit_exceeded";

function protect(value, operation) {
  const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    "$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd()); " +
    "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::" + operation +
    "($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))";
  return new Promise((resolve, reject) => {
    const child = execFile(shell, ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 10000 }, (error, stdout) => {
        if (error) reject(new Error("Windows could not access protected ChatGPT credentials."));
        else resolve(stdout.trim());
      });
    child.stdin.on("error", () => {});
    child.stdin.end(value);
  });
}

async function pack(state) {
  if (process.platform !== "win32") return state;
  return { protected: await protect(Buffer.from(JSON.stringify(state)).toString("base64"), "Protect") };
}

async function unpack(credentials) {
  if (!credentials) return { hostId: null, accounts: [], active: null };
  if (process.platform !== "win32") return credentials;
  try {
    return JSON.parse(Buffer.from(await protect(credentials.protected, "Unprotect"), "base64").toString("utf8"));
  } catch {
    throw new Error("Windows could not read protected ChatGPT credentials.");
  }
}

function storagePath(home) {
  const directory = process.platform === "win32" ? path.join(home, "AppData", "Local") : home;
  return path.join(directory, ".pleiad-agent", "chatgpt-session.json");
}

function accountStatus(account) {
  return { id: account.clientId, email: account.email, connected: Boolean(account.tokens?.access && !account.signingOut),
    planEnabled: Boolean(account.tokens?.scopes.includes(DIRECT_SCOPE)), limited: account.limited === true,
    models: account.models ?? [] };
}

export function createChatGptSession({ home = os.homedir(), fetchImpl } = {}) {
  const options = { pathOverride: storagePath(home), lockWaitMs: 40000 };
  const inFlight = new Map();
  const readStore = async () => {
    assertLocal();
    try {
      const { store } = await readAuthProfilesStore(options);
      return await unpack(store.profiles.chatgpt?.credentials);
    } catch {
      throw new Error("Could not read local ChatGPT sign-in information.");
    }
  };
  async function change(mutator) {
    assertLocal();
    let result;
    await updateAuthProfile("chatgpt", async profile => {
      const state = await unpack(profile?.credentials);
      result = await mutator(state);
      return { provider: PROVIDER, mode: "oauth", credentials: await pack(state) };
    }, options);
    return result;
  }
  const selected = (state, id) => state.accounts.find(account => account.clientId === (id ?? state.active));

  return {
    async status({ cwd } = {}) {
      const state = await readStore();
      let legacy = false;
      for (const directory of new Set([home, cwd].filter(Boolean))) {
        try {
          const { store } = await readAuthProfilesStore({ homeDir: home, cwd: directory });
          legacy ||= Object.values(store.profiles).some(profile => profile.provider === "openai-codex");
        } catch {
          // An unreadable obsolete file does not stop official sign-in.
        }
      }
      return { active: state.active, accounts: state.accounts.map(accountStatus), legacy };
    },
    async login({ id, openBrowser, signal, consent } = {}) {
      const prepared = await change(state => {
        state.hostId ??= "urn:uuid:" + randomUUID();
        const account = id ? selected(state, id) : null;
        if (id && !account) throw new Error("ChatGPT account was not found.");
        if (account?.signingOut) throw new Error("Finish signing out before signing in again.");
        return { hostId: state.hostId, account };
      });
      const account = await authorize({ ...prepared, openBrowser, signal, consent, fetchImpl });
      return change(state => {
        signal?.throwIfAborted();
        const prior = selected(state, account.clientId);
        if (prior && (prior.signingOut || prior.subject !== account.subject ||
            prior.tokens?.idToken !== prepared.account?.tokens?.idToken)) {
          throw new Error("The ChatGPT connection changed during sign-in. Try again.");
        }
        account.models = prior?.models ?? [];
        if (prior) state.accounts[state.accounts.indexOf(prior)] = account;
        else state.accounts.push(account);
        state.active = account.clientId;
        return { ...accountStatus(account), firstSignIn: !prior && account.tokens.scopes.includes(DIRECT_SCOPE) };
      });
    },
    async logout(id) {
      const account = await change(state => {
        const selectedAccount = selected(state, id);
        if (selectedAccount?.tokens) selectedAccount.signingOut = true;
        return selectedAccount;
      });
      if (!account?.tokens) return { revoked: true };
      for (const controller of inFlight.get(account.clientId) ?? []) controller.abort();
      const revoked = await revoke(account, fetchImpl);
      await change(state => {
        const current = selected(state, account.clientId);
        if (current?.signingOut && current.tokens?.access === account.tokens.access) {
          delete current.tokens;
          delete current.limited;
          delete current.signingOut;
        }
      });
      return { revoked };
    },
    watchRequest(id) {
      const controller = new AbortController();
      const requests = inFlight.get(id) ?? new Set();
      inFlight.set(id, requests);
      requests.add(controller);
      return { signal: controller.signal, close() {
        requests.delete(controller);
        if (!requests.size) inFlight.delete(id);
      } };
    },
    async clearInvalid(account) {
      return change(state => {
        const current = selected(state, account.clientId);
        if (!current?.signingOut && current?.tokens?.access === account.tokens.access) delete current.tokens;
      });
    },
    async updateModels(id, models) {
      return change(state => {
        const account = selected(state, id);
        if (account?.tokens) account.models = models;
      });
    },
    async resumeUsage(id) {
      return change(state => {
        const account = selected(state, id);
        if (account) delete account.limited;
      });
    },
    async markLimited(id) {
      return change(state => {
        const account = selected(state, id);
        if (account?.tokens) account.limited = true;
      });
    },
    async credentials(id, { allowLimited = false } = {}) {
      const validate = account => {
        if (!account?.tokens?.access || account.signingOut) throw new Error("Sign in with ChatGPT to use your plan.");
        if (!account.tokens.scopes.includes(DIRECT_SCOPE)) throw new Error("Enable ChatGPT plan usage in the connection settings.");
        if (account.limited && !allowLimited) throw chatGptResponseError(429, USAGE_LIMIT);
        return account;
      };
      const needsRefresh = ({ tokens }) => {
        const now = Date.now();
        return tokens.expires <= now || (tokens.expires - 60000 <= now && tokens.earliestRefresh <= now);
      };
      const current = validate(selected(await readStore(), id));
      if (!needsRefresh(current)) return current;
      const refreshed = await change(async state => {
        const account = validate(selected(state, current.clientId));
        if (!needsRefresh(account)) return account;
        try {
          account.tokens = await refresh(account, fetchImpl);
          return account;
        } catch (error) {
          if (error.code !== "CHATGPT_INVALID_GRANT") throw error;
          delete account.tokens;
          return null;
        }
      });
      return validate(refreshed);
    }
  };
}

export const chatGptSession = createChatGptSession();

export function chatGptResponseError(status, code) {
  let message = "ChatGPT could not complete the request.";
  switch (code) {
    case USAGE_LIMIT:
      message = "ChatGPT usage limit reached. Review your limit at https://chatgpt.com/settings/usage.";
      break;
    case "subscription_sharing_usage_unavailable":
    case "subscription_sharing_user_unavailable":
      message = "ChatGPT usage is temporarily unavailable. Try again later.";
      break;
    case "subscription_sharing_invalid_user":
      message = "ChatGPT did not accept this sign-in. Sign in again in connection settings.";
      break;
    case "subscription_sharing_user_not_eligible":
      message = "ChatGPT plan usage is unavailable for this account or workspace.";
      break;
    case "subscription_sharing_unsupported_capability":
      message = "The selected model or request feature is unavailable with ChatGPT plan usage.";
      break;
    case "context_length_exceeded":
      message = "The conversation exceeds the model's context window.";
      break;
    default:
      if (status === 401) message = "ChatGPT did not accept this sign-in. Check your ChatGPT connection.";
      else if (status === 403) message = "OpenAI did not allow ChatGPT plan usage for this request.";
      else if (status === 503) message = "ChatGPT is temporarily unavailable. Try again later.";
  }
  return Object.assign(new Error(message), code === USAGE_LIMIT || code === "context_length_exceeded" ? { code } : {});
}
