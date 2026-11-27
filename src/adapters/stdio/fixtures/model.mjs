import http from "node:http";

const sse = (response, choice) => response.write("data: " + JSON.stringify({
  choices: [choice && { index: 0, ...choice }].filter(Boolean)
}) + "\n\n");

export async function startScriptedModel({ token = null } = {}) {
  const calls = [];
  let release;
  let stalled;
  const hold = () => {
    stalled = new Promise(resolve => { release = resolve; });
  };
  const server = http.createServer(async (request, response) => {
    if (token && request.headers.authorization !== "Bearer " + token) {
      response.writeHead(401).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    calls.push(body);
    const last = body.messages.at(-1);
    const lastText = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content);
    if (lastText.includes("[fixture:fail]")) {
      response.writeHead(400).end("scripted upstream failure");
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (lastText.includes("[fixture:hold]")) {
      sse(response, { delta: { content: "Waiting for stop" } });
      await new Promise(resolve => response.once("close", resolve));
      return;
    }
    if (lastText.includes("[fixture:read]")) {
      const filePath = "添付 ファイル.txt";
      sse(response, { delta: { tool_calls: [{ index: 0, id: "fixture-read-" + calls.length, type: "function",
        function: { name: "read_file", arguments: JSON.stringify({ filePath }) } }] }, finish_reason: "tool_calls" });
      if (stalled) await Promise.race([stalled, new Promise(resolve => response.once("close", resolve))]);
    } else {
      const result = body.messages.findLast(message => message.role === "tool")?.content;
      const output = lastText.includes("[fixture:again]") ? "Resumed: " + (result ?? "missing history") :
        last.role === "tool" ? "Read: " + lastText : "Echo: " + lastText;
      sse(response, { delta: { content: output }, finish_reason: "stop" });
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    calls,
    hold,
    release() { release?.(); stalled = null; },
    async close() {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
  };
}
