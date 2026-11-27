const imageMimes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function mcpResultImages(message) {
  const block = message.content.find(entry => entry?.kind === "tool_result");
  if (block?.result?.kind !== "mcp") return [];
  const blocks = block.result.data?.response?.content;
  if (!Array.isArray(blocks)) return [];
  return blocks.filter(item => item?.type === "image" && imageMimes.has(item.mimeType) &&
    typeof item.data === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(item.data))
    .map(item => ({ kind: "image", mime: item.mimeType, dataBase64: item.data }));
}

export function withoutMcpImageBytes(payload) {
  const raw = payload?.data?.response;
  if (payload?.kind !== "mcp" || !Array.isArray(raw?.content)) return payload;
  return { ...payload, data: { ...payload.data, response: { ...raw,
    content: raw.content.map(item => item?.type === "image" ? { type: "image", mimeType: item.mimeType } : item)
  } } };
}
