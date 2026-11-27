/** Honor HTTP_PROXY, HTTPS_PROXY and NO_PROXY for outbound tools. */
import { EnvHttpProxyAgent, fetch as undiciFetch } from "undici";

let agent = null;

export function getProxyAwareFetch(env = process.env) {
  const proxied = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  if (!proxied) return globalThis.fetch;
  // One process-wide agent: it re-reads NO_PROXY per request, and pooling
  // beats constructing a dispatcher per call.
  agent ??= new EnvHttpProxyAgent();
  return (input, init = {}) => undiciFetch(input, { ...init, dispatcher: agent });
}

/** Honor HTTP_PROXY, HTTPS_PROXY and NO_PROXY for outbound tools. */
export function _resetProxyAgentForTest() {
  agent = null;
}
