import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createChatGptSession } from "../src/auth/chatgpt-session.mjs";
import { updateAuthProfile } from "../src/auth/token-store.mjs";
import { listChatGptModels, openChatGptResponse } from "../src/providers/chatgpt-api.mjs";
import { runOpenAiChatGptProvider } from "../src/providers/openai-chatgpt.mjs";

const issuer = "https://auth.openai.com";
const resource = "https://api.openai.com/v1";
const scope = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const registration = "issued-test-client";
const request = { model: "test-model", instructions: "Be helpful", input: [], store: false, stream: true };
const quota = "subscription_sharing_usage_limit_exceeded";
let home;

beforeEach(async () => { home = await mkdtemp(path.join(os.tmpdir(), "pleiad-chatgpt-test-")); });
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function jwt(claims) {
  const encode = object => Buffer.from(JSON.stringify(object)).toString("base64url");
  const input = encode({ alg: "RS256", kid: "test-key" }) + "." + encode(claims);
  return input + "." + sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
}

function fakeOpenAi() {
  const state = { opens: [], subject: "test-user", tokenGrants: [], revocations: [], expires: 3600, granted: scope };
  const token = (overrides = {}) => Response.json({
    access_token: "fixture-access-value", refresh_token: "fixture-refresh-value",
    expires_in: state.expires, earliest_refresh_at: 0, scope: state.granted, token_type: "Bearer", ...overrides
  });
  const fetchImpl = vi.fn(async (url, options) => {
    if (url === issuer + "/.well-known/openid-configuration") {
      return Response.json({ issuer, jwks_uri: issuer + "/jwks", revocation_endpoint: issuer + "/revoke" });
    }
    if (url === issuer + "/jwks") {
      return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test-key" }] });
    }
    if (url === issuer + "/api/accounts/oauth/token") {
      const body = Object.fromEntries(options.body);
      state.tokenGrants.push(body);
      expect(body.client_id).toBe(registration);
      expect(body.resource).toBe(resource);
      if (body.grant_type === "refresh_token") return token({ access_token: "fixture-replacement-access", refresh_token: "fixture-rotated-refresh", expires_in: 3600 });
      const auth = state.opens.at(-1);
      expect(body).toMatchObject({ grant_type: "authorization_code", code: "test-code", redirect_uri: auth.get("redirect_uri") });
      expect(createHash("sha256").update(body.code_verifier).digest("base64url")).toBe(auth.get("code_challenge"));
      if (state.rejectGrant) {
        state.rejectGrant = false;
        return Response.json({ error: "invalid_grant", detail: "do not display" }, { status: 400 });
      }
      if (state.invalidToken) return Response.json({ detail: "never show this response" });
      const identity = jwt({ iss: issuer, aud: registration, nonce: state.invalidNonce ? "wrong" : auth.get("nonce"),
        sub: state.subject, email: "fixture@example.test", exp: Date.now() / 1000 + 3600 });
      return token({ id_token: identity });
    }
    if (url === issuer + "/revoke") {
      state.revocations.push(Object.fromEntries(options.body));
      return new Response(null, { status: state.revokeStatus ?? 200 });
    }
    if (url === resource + "/models") {
      expect(options.headers.authorization).toBe("Bearer fixture-access-value");
      return Response.json({ models: [{ slug: "test-model", display_name: "Test model", visibility: "list" },
        { slug: "internal-model", visibility: "hide" }] });
    }
    if (url === resource + "/responses") {
      expect(options.headers.authorization).toBe("Bearer fixture-access-value");
      expect(JSON.parse(options.body)).toMatchObject({ model: "test-model", store: false, stream: true });
      return state.response();
    }
    throw new Error("unexpected test URL");
  });
  const session = createChatGptSession({ home, fetchImpl });
  const openBrowser = async href => {
    const url = new URL(href);
    expect(url.origin + url.pathname).toBe(issuer + "/api/accounts/authorize");
    expect(url.searchParams.get("resource")).toBe(resource);
    expect(url.searchParams.get("scope")).toBe(scope);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
    const callback = new URL(url.searchParams.get("redirect_uri"));
    expect(callback.hostname).toBe("127.0.0.1");
    expect(callback.pathname).toBe("/auth/callback");
    state.opens.push(url.searchParams);
    callback.search = new URLSearchParams({ code: "test-code", client_id: state.wrongClient ?? registration, state: "wrong" });
    expect((await fetch(callback)).status).toBe(400);
    callback.searchParams.set("state", url.searchParams.get("state"));
    expect((await fetch(callback)).status).toBe(200);
  };
  return { state, fetchImpl, session, login: options => session.login({ ...options, openBrowser }), token };
}

test("registers with PKCE, retries with the issued ID, and checks the original account and registration", async () => {
  const api = fakeOpenAi();
  api.state.rejectGrant = true;
  const login = await api.login();
  expect(login).toMatchObject({ id: registration, email: "fixture@example.test", connected: true, firstSignIn: true });
  const [initial, retry] = api.state.opens;
  expect(initial.get("client_id")).toBe("dynamic_agent_client");
  expect(initial.get("agent_name_hint")).toBe("Pleiad Agent");
  expect(retry.get("client_id")).toBe(registration);
  expect(retry.has("agent_name_hint")).toBe(false);
  expect(retry.get("state")).not.toBe(initial.get("state"));
  expect(retry.get("code_challenge")).not.toBe(initial.get("code_challenge"));
  expect(retry.get("ext_agent_host_id")).toBe(initial.get("ext_agent_host_id"));
  api.state.subject = "someone-else";
  await expect(api.login({ id: registration })).rejects.toThrow("original ChatGPT account");
  expect(api.state.opens.at(-1).get("id_token_hint")).toBeTruthy();
  api.state.wrongClient = "other-workspace";
  await expect(api.login({ id: registration })).rejects.toThrow("invalid sign-in callback");
  expect((await api.session.status()).accounts).toHaveLength(1);

  const root = process.platform === "win32" ? path.join(home, "AppData", "Local") : home;
  const credentials = path.join(root, ".pleiad-agent", "chatgpt-session.json");
  if (process.platform === "win32") {
    const text = await readFile(credentials, "utf8");
    expect(text).toContain('"protected"');
    expect(text).not.toContain("fixture-refresh-value");
  } else {
    expect((await stat(credentials)).mode & 0o777).toBe(0o600);
  }
}, 30000);

test("a declined scope leaves the account signed in, and a bad token or nonce is never saved", async () => {
  const api = fakeOpenAi();
  api.state.invalidToken = true;
  await expect(api.login()).rejects.toThrow("invalid token response");
  api.state.invalidToken = false;
  api.state.invalidNonce = true;
  await expect(api.login()).rejects.toThrow("verify the ChatGPT account");
  expect((await api.session.status()).accounts).toEqual([]);
  api.state.invalidNonce = false;
  api.state.granted = "openid profile email";
  expect(await api.login()).toMatchObject({ connected: true, planEnabled: false });
  await expect(api.session.credentials(registration)).rejects.toThrow("Enable ChatGPT plan usage");
  api.state.granted = scope;
  expect(await api.login({ id: registration, consent: true })).toMatchObject({ planEnabled: true });
  expect(api.state.opens.at(-1).get("prompt")).toBe("consent");
}, 30000);

test("serializes rotating refresh across two Node processes and revokes the replacement", async () => {
  const api = fakeOpenAi();
  api.state.expires = 1;
  await api.login();
  const refreshes = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    refreshes.push(Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8"))));
    const response = await api.token({ access_token: "fixture-replacement-access", refresh_token: "fixture-rotated-refresh", expires_in: 3600 }).text();
    res.writeHead(200, { "Content-Type": "application/json" }).end(response);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const subprocess = `
    import { createChatGptSession } from ${JSON.stringify(new URL("../src/auth/chatgpt-session.mjs", import.meta.url).href)};
    const session = createChatGptSession({
      home: process.argv[1],
      fetchImpl: (url, options) => fetch(process.argv[2], options)
    });
    const result = await session.credentials(process.argv[3]);
    if (result.tokens.access !== "fixture-replacement-access") process.exitCode = 1;
  `;
  const run = () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", subprocess, home,
    "http://127.0.0.1:" + server.address().port, registration], { timeout: 20000 });
  try {
    await Promise.all([run(), run()]);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  expect(refreshes).toEqual([{ grant_type: "refresh_token", client_id: registration, refresh_token: "fixture-refresh-value", resource }]);
  expect(await api.session.logout(registration)).toEqual({ revoked: true });
  expect(api.state.revocations).toEqual([{ client_id: registration, token_type_hint: "refresh_token", token: "fixture-rotated-refresh" }]);
  await expect(api.session.credentials(registration)).rejects.toThrow("Sign in with ChatGPT");
  expect((await api.session.status()).accounts[0]).toMatchObject({ id: registration, connected: false });
}, 35000);

const stream = (...events) => new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
  { headers: { "Content-Type": "text/event-stream" } });

test("lists selectable models, streams inference, pauses on HTTP and streaming limits and sanitizes failures", async () => {
  const { session, fetchImpl, login, state } = fakeOpenAi();
  await login();
  const options = { id: registration, session, fetchImpl };
  expect(await listChatGptModels(options)).toEqual([{ id: "test-model", name: "Test model" }]);
  state.response = () => stream({ type: "response.output_text.delta", delta: "hello" },
    { type: "response.completed", response: { status: "completed", output: [] } });
  const run = () => runOpenAiChatGptProvider({ provider: {}, model: "test-model", prompt: "Hello", stream: false,
    request: body => openChatGptResponse(body, options) });
  expect(await run()).toMatchObject({ message: { content: "hello" } });

  state.response = () => Response.json({ error: { code: quota, message: "secret upstream body" } }, { status: 429 });
  const limited = await openChatGptResponse(request, options);
  expect(limited.status).toBe(429);
  expect(await limited.json()).toEqual({ error: { code: quota } });
  const count = fetchImpl.mock.calls.length;
  await expect(run()).rejects.toThrow("usage limit reached");
  expect(fetchImpl.mock.calls).toHaveLength(count);
  await session.resumeUsage(registration);
  state.response = () => stream({ type: "response.failed", response: { error: { code: quota, message: "secret upstream body" } } });
  await expect(run()).rejects.toThrow("usage limit reached");
  expect((await session.status()).accounts[0].limited).toBe(true);

  await session.resumeUsage(registration);
  state.response = () => new Response("secret upstream body");
  expect((await openChatGptResponse(request, options)).status).toBe(502);
  state.response = () => stream({ type: "response.output_text.delta", delta: "unfinished" });
  await expect(run()).rejects.toThrow("before completion");
  await expect(openChatGptResponse({ ...request, background: true }, options)).rejects.toThrow("unavailable");
  state.response = () => Response.json({ error: { code: "subscription_sharing_invalid_user" } }, { status: 401 });
  await expect(run()).rejects.toThrow("did not accept");
  expect((await session.status()).accounts[0].connected).toBe(false);
}, 35000);

test("reports old profiles without adopting their tokens, and denies cloud operations before I/O", async () => {
  const { login, session, fetchImpl } = fakeOpenAi();
  await updateAuthProfile("openai-codex:old", () => ({
    provider: "openai-codex", mode: "oauth", credentials: { access: "fixture-old-access" }
  }), { homeDir: home, cwd: home });
  expect(await session.status({ cwd: home })).toEqual({ active: null, accounts: [], legacy: true });
  vi.stubEnv("AGENT_HOST_KIND", "cloud");
  await expect(session.status()).rejects.toThrow("PC only");
  await expect(login()).rejects.toThrow("PC only");
  await expect(openChatGptResponse(request, { session, fetchImpl })).rejects.toThrow("PC only");
  expect(fetchImpl).not.toHaveBeenCalled();
});

test("passes reasoningEffort \"none\" through as reasoning.effort", async () => {
  const request = vi.fn(async () => new Response(
    'data: {"type":"response.completed","response":{"status":"completed","usage":{}}}\n\n',
    { headers: { "content-type": "text/event-stream" } }
  ));
  await runOpenAiChatGptProvider({
    provider: { type: "openai-chatgpt", defaultModel: "gpt-test", reasoningEffort: "none" },
    messages: [{ role: "user", content: "hi" }],
    request,
    stream: false
  });
  expect(request.mock.calls[0][0].reasoning).toEqual({ effort: "none" });
});
