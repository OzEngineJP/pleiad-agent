import { once } from "node:events";

export const VERSION = 1;
const MAX_FRAME = 16 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export function encodeFrame(frame) {
  const data = Buffer.from(JSON.stringify(frame) + "\n");
  if (data.length > MAX_FRAME) throw new Error("Frame too large");
  return data;
}

export async function* readFrames(input) {
  let pending = [];
  let length = 0;
  for await (const chunk of input) {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      length += end - start;
      if (length >= MAX_FRAME) throw new Error("Frame too large");
      pending.push(chunk.subarray(start, end));
      if (newline === -1) break;
      const value = JSON.parse(utf8.decode(Buffer.concat(pending, length)));
      if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.type !== "string") {
        throw new Error("Invalid frame");
      }
      pending = [];
      length = 0;
      start = end + 1;
      yield value;
    }
  }
  if (length) throw new Error("Incomplete frame");
}

export async function writeFrame(output, frame) {
  if (!output.write(encodeFrame(frame))) await once(output, "drain");
}
