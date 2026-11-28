import { assertLocal } from "../auth/oauth/openai-chatgpt.mjs";
import { chatGptSession, chatGptResponseError } from "../auth/chatgpt-session.mjs";
import { parseSseStream } from "./sse.mjs";

const ROOT = "https://api.openai.com/v1";
const LIMIT = "subscription_sharing_usage_limit_exceeded";
const CODES = new Set([
  LIMIT, "subscription_sharing_invalid_user", "subscription_sharing_usage_unavailable", "subscription_sharing_user_unavailable",
  "subscription_sharing_user_not_eligible", "subscription_sharing_unsupported_capability"
]);
const FIELDS = ["model", "instructions", "input", "store", "stream", "tools", "reasoning"];

async function send(fetchImpl, url, options) {
  try {
    return await fetchImpl(url, { ...options, redirect: "error" });
  } catch {
    options.signal?.throwIfAborted();
    throw new Error("Could not reach the OpenAI API.");
  }
}

async function applyError(code, session, account) {
  if (code === LIMIT) await session.markLimited(account.clientId);
  if (code === "subscription_sharing_invalid_user") await session.clearInvalid(account);
  return CODES.has(code) ? code : undefined;
}

async function errorCode(response, session, account) {
  const payload = await response.json().catch(() => null);
  return applyError(payload?.error?.code, session, account);
}

export async function listChatGptModels({ id, signal, session = chatGptSession, fetchImpl = fetch } = {}) {
  assertLocal();
  const account = await session.credentials(id, { allowLimited: true });
  const response = await send(fetchImpl, ROOT + "/models", {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    headers: { authorization: "Bearer " + account.tokens.access }
  });
  if (!response.ok) throw chatGptResponseError(response.status, await errorCode(response, session, account));
  const payload = await response.json().catch(() => null);
  if (!Array.isArray(payload?.models)) throw new Error("OpenAI returned an invalid ChatGPT model list.");
  const models = payload.models.filter(row => row?.visibility === "list" && typeof row.slug === "string" && row.slug)
    .map(row => ({ id: row.slug, name: typeof row.display_name === "string" ? row.display_name : row.slug }));
  await session.updateModels(account.clientId, models);
  return models;
}

export async function openChatGptResponse(body, { id, signal, session = chatGptSession, fetchImpl = fetch } = {}) {
  assertLocal();
  if (!body || Object.keys(body).some(key => !FIELDS.includes(key)) ||
      body.store !== false || body.stream !== true || typeof body.model !== "string" ||
      !Array.isArray(body.input) || typeof body.instructions !== "string" ||
      (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some(group =>
        group?.type !== "namespace" || !Array.isArray(group.tools) ||
        group.tools.some(tool => tool?.type !== "function"))))) {
    throw new Error("This request uses a feature unavailable with ChatGPT plan usage.");
  }
  const account = await session.credentials(id);
  const request = session.watchRequest(account.clientId);
  signal = signal ? AbortSignal.any([signal, request.signal]) : request.signal;
  let response;
  try {
    response = await send(fetchImpl, ROOT + "/responses", {
      method: "POST", signal, body: JSON.stringify(body),
      headers: { authorization: "Bearer " + account.tokens.access, "content-type": "application/json" }
    });
    if (!response.ok) {
      const code = await errorCode(response, session, account);
      const requestId = response.headers.get("x-request-id");
      const headers = /^req_[a-zA-Z0-9]{1,80}$/.test(requestId ?? "") ? { "x-request-id": requestId } : {};
      request.close();
      return Response.json({ error: { code } }, { status: response.status, headers });
    }
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
      await response.body?.cancel();
      request.close();
      return Response.json({ error: {} }, { status: 502 });
    }
  } catch (error) {
    request.close();
    throw error;
  }
  async function* events() {
    try {
      for await (const event of parseSseStream(response.body, { signal })) {
        if (typeof event.type !== "string" || Object.hasOwn(event, "data")) break;
        if (["error", "response.error", "response.failed", "response.incomplete"].includes(event.type)) {
          const code = event.response?.error?.code ?? event.error?.code ?? event.code;
          yield { type: event.type, code: await applyError(code, session, account) };
          return;
        }
        // Forward only the data used by the agent. Upstream metadata and
        // structured error bodies stay inside this boundary.
        const safe = {};
        for (const key of ["type", "output_index", "delta", "arguments", "item"]) {
          if (Object.hasOwn(event, key)) safe[key] = event[key];
        }
        if (event.type === "response.completed") {
          const { status, output, usage } = event.response ?? {};
          safe.response = { status, output, usage };
        }
        yield safe;
        if (event.type === "response.completed") return;
      }
    } catch {
      signal.throwIfAborted();
    } finally {
      request.close();
    }
  }
  const iterator = events();
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    async pull(controller) {
      const { value, done } = await iterator.next();
      if (done) return controller.close();
      const safe = JSON.stringify(value).replaceAll(account.tokens.access, "[redacted]");
      controller.enqueue(encoder.encode("data: " + safe + "\n\n"));
    },
    cancel() {
      request.close();
      return iterator.return();
    }
  }), { headers: { "content-type": "text/event-stream" } });
}
