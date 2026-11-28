import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createImageServer, type ImageServerDeps } from "../../src/mcp/image-server.js";
import { IMAGE_OUTPUT_DIR } from "../../src/mcp/server-config.js";
import { createWorkspace } from "./workflow-fixtures.js";

export const PNG = Buffer.from("fake-png-bytes");
export const API_KEY = "sk-or-test-key";

export const IMAGE_CONFIG =
  "image_generation: {enabled: true, model: openai/gpt-image-2, max_calls: 2}";
export const IMAGE_KEY_ENV = { OPENROUTER_API_KEY: "sk-or-secret" };

export const imageResponse = (
  images: { bytes?: Buffer; media_type?: string }[] = [{}],
  cost = 0.04,
) => ({
  created: 1,
  data: images.map(({ bytes = PNG, media_type = "image/png" }) => ({
    b64_json: bytes.toString("base64"),
    media_type,
  })),
  usage: { cost },
});

export const imageResponseWithoutCost = () => {
  const { usage: _usage, ...rest } = imageResponse();
  return rest;
};

export const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A fetch that answers each call from `answers` in order and records the requests. */
type Answer = Response | ((signal: AbortSignal) => Promise<Response>);
type Recorded = {
  url: string;
  headers: Record<string, string>;
  body: { n?: number } & Record<string, unknown>;
};

export function fakeFetch(...answers: Answer[]) {
  const requests: Recorded[] = [];
  const impl = async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)),
    });
    const body = requests.at(-1)?.body;
    const answer =
      answers[requests.length - 1] ??
      jsonResponse(imageResponse(Array.from({ length: body?.n ?? 1 }, () => ({}))));
    return typeof answer === "function" ? answer(init?.signal as AbortSignal) : answer;
  };
  return { fetch: impl as typeof fetch, requests };
}

export async function connectImageServer(
  files: Record<string, string> = {},
  overrides: Partial<ImageServerDeps> = {},
) {
  const { root } = await createWorkspace(files);
  const server = createImageServer({
    apiKey: API_KEY,
    workspace: root,
    model: "openai/gpt-image-2",
    allowedModels: ["openai/gpt-image-2", "bytedance-seed/seedream-4.5"],
    maxCalls: 3,
    maxImages: 4,
    ...overrides,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await mcp.callTool({ name, arguments: args });
    const [part] = result.content as { text: string }[];
    return { text: part?.text ?? "", isError: result.isError === true };
  };
  const saved = () => readdir(join(root, IMAGE_OUTPUT_DIR)).catch(() => []);
  return { root, call, saved, close: () => mcp.close() };
}

/** A response that never arrives; the request rejects when its signal aborts. */
export const hangUntilAborted = (signal: AbortSignal) =>
  new Promise<Response>((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
  );
