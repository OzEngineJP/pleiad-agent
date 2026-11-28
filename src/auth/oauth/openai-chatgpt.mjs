import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const ISSUER = "https://auth.openai.com";
export const RESOURCE = "https://api.openai.com/v1";
export const DIRECT_SCOPE = "chatgpt.tokens.use.direct";
const DYNAMIC_CLIENT = "dynamic_agent_client";
const SCOPES = ["openid", "profile", "email", "offline_access", "resource.invoke", DIRECT_SCOPE];
const CALLBACK_PATH = "/auth/callback";
const INVALID_REFRESH = new Set(["invalid_grant", "invalid_refresh_token", "token_expired",
  "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"]);

export function assertLocal() {
  if (process.env.AGENT_HOST_KIND === "cloud") throw new Error("ChatGPT sign-in is available on your PC only.");
}

export async function requestJson(url, options, fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl(url, { ...options, redirect: "error", signal: AbortSignal.timeout(10000) });
  } catch {
    throw new Error("Could not reach OpenAI.");
  }
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

function form(fields) {
  return { method: "POST", body: new URLSearchParams(fields) };
}

function checkedEndpoint(value) {
  if (typeof value !== "string" || !value.startsWith(ISSUER + "/")) throw new Error("Invalid OpenAI discovery document.");
  return value;
}

async function discovery(fetchImpl) {
  const { status, data } = await requestJson(ISSUER + "/.well-known/openid-configuration", {}, fetchImpl);
  if (status !== 200 || data?.issuer !== ISSUER) throw new Error("Invalid OpenAI discovery document.");
  return data;
}

function jwtPart(part) {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

async function validateIdentity(token, { clientId, nonce, fetchImpl }) {
  const configuration = await discovery(fetchImpl);
  const { status, data } = await requestJson(checkedEndpoint(configuration.jwks_uri), {}, fetchImpl);
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || status !== 200) throw new Error();
    const [headerPart, payloadPart, signature] = parts;
    const header = jwtPart(headerPart);
    const claims = jwtPart(payloadPart);
    const keys = data.keys.filter(key => key.kid === header.kid && key.kty === "RSA");
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (header.alg !== "RS256" || typeof header.kid !== "string" || keys.length !== 1 ||
        !verify("RSA-SHA256", Buffer.from(headerPart + "." + payloadPart),
          createPublicKey({ key: keys[0], format: "jwk" }), Buffer.from(signature, "base64url")) ||
        claims.iss !== ISSUER || !audience.includes(clientId) ||
        ((audience.length > 1 || claims.azp !== undefined) && claims.azp !== clientId) ||
        !Number.isFinite(claims.exp) || claims.exp <= Date.now() / 1000 ||
        claims.nonce !== nonce || typeof claims.sub !== "string" || !claims.sub) throw new Error();
    return { subject: claims.sub, email: typeof claims.email === "string" ? claims.email : null };
  } catch {
    throw new Error("Could not verify the ChatGPT account.");
  }
}

async function exchange(fields, fetchImpl) {
  const { status, data } = await requestJson(ISSUER + "/api/accounts/oauth/token",
    form({ ...fields, resource: RESOURCE }), fetchImpl);
  if (status !== 200) {
    const error = new Error("ChatGPT authorization could not be completed (" + status + ").");
    if (INVALID_REFRESH.has(data?.error)) error.code = "CHATGPT_INVALID_GRANT";
    throw error;
  }
  if (typeof data?.scope !== "string" || !Number.isFinite(data.expires_in) || data.expires_in <= 0 ||
      typeof data.token_type !== "string" || data.token_type.toLowerCase() !== "bearer" ||
      typeof data.access_token !== "string" || !data.access_token ||
      (data.scope.split(/\s+/).includes(DIRECT_SCOPE) &&
        (typeof data.refresh_token !== "string" || !data.refresh_token))) {
    throw new Error("OpenAI returned an invalid token response.");
  }
  return {
    access: data.access_token, refresh: data.refresh_token, idToken: data.id_token,
    expires: Date.now() + data.expires_in * 1000, scopes: data.scope.split(/\s+/),
    earliestRefresh: Number.isFinite(data.earliest_refresh_at) ? data.earliest_refresh_at * 1000 : 0
  };
}

export async function authorize(options) {
  assertLocal();
  const timeout = AbortSignal.timeout(600000);
  const transactionSignal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    return await authorizeOnce({ ...options, transactionSignal });
  } catch (error) {
    if (!error.issuedClientId) throw error;
    return authorizeOnce({ ...options, transactionSignal, retryClientId: error.issuedClientId });
  }
}

async function authorizeOnce({ hostId, account, openBrowser, consent, fetchImpl, transactionSignal, retryClientId }) {
  transactionSignal.throwIfAborted();
  const state = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const server = createServer();
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const redirectUri = "http://127.0.0.1:" + server.address().port + CALLBACK_PATH;
    const url = new URL(ISSUER + "/api/accounts/authorize");
    url.search = new URLSearchParams({
      client_id: account?.clientId ?? retryClientId ?? DYNAMIC_CLIENT, ext_agent_host_id: hostId,
      response_type: "code", redirect_uri: redirectUri, scope: SCOPES.join(" "), resource: RESOURCE,
      state, nonce, code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url")
    }).toString();
    if (!account && !retryClientId) url.searchParams.set("agent_name_hint", "Pleiad Agent");
    if (account?.tokens?.idToken) url.searchParams.set("id_token_hint", account.tokens.idToken);
    if (consent) url.searchParams.set("prompt", "consent");
    const callback = new Promise((resolve, reject) => {
      const cancel = () => reject(new Error("ChatGPT sign-in was cancelled or timed out."));
      transactionSignal.addEventListener("abort", cancel, { once: true });
      if (transactionSignal.aborted) cancel();
      server.on("request", (req, res) => {
        let incoming;
        try { incoming = new URL(req.url, redirectUri); }
        catch { res.writeHead(400).end(); return; }
        const params = incoming.searchParams;
        const valid = req.method === "GET" && incoming.pathname === CALLBACK_PATH &&
          req.headers.host === new URL(redirectUri).host && params.getAll("state").length === 1 &&
          params.get("state") === state;
        res.writeHead(valid ? 200 : 400, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end(valid ? "Return to Pleiad Agent to see your sign-in status." : "Invalid sign-in callback.");
        if (valid) {
          transactionSignal.removeEventListener("abort", cancel);
          resolve(params);
        }
      });
    });
    const [, params] = await Promise.all([Promise.resolve().then(() => openBrowser(url.href)), callback]);
    if (params.has("error")) throw new Error("ChatGPT sign-in or plan access was declined.");
    const returnedId = params.get("client_id");
    const clientId = account?.clientId ?? retryClientId ?? returnedId;
    const code = params.get("code");
    if (!code || params.getAll("code").length !== 1 || params.getAll("client_id").length > 1 ||
        !clientId || clientId === DYNAMIC_CLIENT || (returnedId !== null && returnedId !== clientId)) {
      throw new Error("OpenAI returned an invalid sign-in callback.");
    }
    const tokens = await exchange({
      grant_type: "authorization_code", client_id: clientId, code,
      redirect_uri: redirectUri, code_verifier: verifier
    }, fetchImpl).catch(error => {
      if (error.code === "CHATGPT_INVALID_GRANT") error.issuedClientId = clientId;
      throw error;
    });
    const identity = await validateIdentity(tokens.idToken, { clientId, nonce, fetchImpl });
    transactionSignal.throwIfAborted();
    if (account && account.subject !== identity.subject) throw new Error("Select the original ChatGPT account for this workspace.");
    return { clientId, ...identity, tokens };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

export async function refresh(account, fetchImpl) {
  assertLocal();
  const tokens = await exchange({ grant_type: "refresh_token",
    client_id: account.clientId, refresh_token: account.tokens.refresh }, fetchImpl);
  // A refresh grant cannot change the account registration. Keep the previously
  // verified identity token as the hint for a later interactive authorization.
  return { ...tokens, idToken: account.tokens.idToken };
}

export async function revoke(account, fetchImpl = fetch) {
  assertLocal();
  if (!account.tokens?.refresh) return true;
  let endpoint;
  for (const backoff of [0, 250, 1000]) {
    if (backoff) await delay(backoff);
    try {
      endpoint ??= checkedEndpoint((await discovery(fetchImpl)).revocation_endpoint);
      const response = await fetchImpl(endpoint, {
        ...form({ token: account.tokens.refresh, token_type_hint: "refresh_token", client_id: account.clientId }),
        redirect: "error", signal: AbortSignal.timeout(5000)
      });
      if (response.status === 200) return true;
      if (response.status < 500) return false;
    } catch {
      // The refresh token is still available for a bounded retry.
    }
  }
  return false;
}
