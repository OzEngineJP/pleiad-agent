import http from "node:http";

const sse = (response, choice) => response.write("data: " + JSON.stringify({
  choices: [choice && { index: 0, ...choice }].filter(Boolean)
}) + "\n\n");

export async function startScriptedModel({ token = null, usage = null, reply } = {}) {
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
    const scripted = await reply?.(body);
    if (response.destroyed) return;
    const script = scripted != null || !body.tools?.length || last?.role === "tool"
      ? null : lastText.match(/\[fixture:(read|write|outside|survey|mcp)(?::([a-zA-Z0-9_]+))?\]/);
    const tool = body.tools?.length && typeof scripted?.tool?.name === "string" ? scripted.tool : null;
    if (script || tool) {
      const [, step, selected] = script ?? [null, "custom"];
      const cases = {
        read: { name: "read_file", args: { filePath: "添付 ファイル.txt" } },
        write: { name: "write_file", args: { filePath: "結果 ファイル.txt", content: "proposed text" } },
        outside: { name: "write_file", args: { filePath: "../outside.txt", content: "outside" } },
        survey: { name: "request_user_action", args: { kind: "survey", summary: "Choose a color",
          spec: { questions: [{ id: "color", prompt: "Color?", type: "single_select", choices: ["Blue", "Red"] }] } } },
        mcp: { name: selected, args: {} }
      };
      const { name, args } = tool ?? cases[step];
      sse(response, { delta: { tool_calls: [{ index: 0, id: "fixture-" + step + "-" + calls.length, type: "function",
        function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" });
      if (stalled) await Promise.race([stalled, new Promise(resolve => response.once("close", resolve))]);
    } else {
      const result = body.messages.findLast(message => message.role === "tool")?.content;
      const output = scripted ?? (lastText.includes("[fixture:again]") ? "Resumed: " + (result ?? "missing history") :
        last.role === "tool" ? "Read: " + lastText : Array.isArray(last.content) ? "Received an image" : "Echo: " + lastText);
      sse(response, { delta: { content: output }, finish_reason: "stop" });
    }
    if (usage) response.write("data: " + JSON.stringify({ choices: [], usage }) + "\n\n");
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
