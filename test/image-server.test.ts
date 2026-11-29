import { readdir, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IMAGES_URL } from "../src/mcp/image-client.js";
import { IMAGE_MAX_BYTES } from "../src/mcp/image-server.js";
import { IMAGE_OUTPUT_DIR } from "../src/mcp/server-config.js";
import { OUTBOUND_FILE_BYTES } from "../src/poster-contract.js";
import {
  API_KEY,
  connectImageServer,
  fakeFetch,
  hangUntilAborted,
  imageResponse,
  imageResponseWithoutCost,
  jsonResponse,
  PNG,
} from "./helpers/image-fixtures.js";
import { UNSAFE_PATHS, workspaceWithUnsafePaths } from "./helpers/workspace-file-fixtures.js";

const open: { close: () => Promise<void> }[] = [];
afterEach(() => Promise.all(open.splice(0).map((s) => s.close())));

beforeEach(() => {
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => vi.restoreAllMocks());

const setup = async (
  answers: Parameters<typeof fakeFetch>,
  files: Record<string, string> = {},
  overrides: Parameters<typeof connectImageServer>[1] = {},
) => {
  const http = fakeFetch(...answers);
  const server = await connectImageServer(files, { fetch: http.fetch, ...overrides });
  open.push(server);
  return { ...http, ...server };
};

const PATH_LINE = new RegExp(`^${IMAGE_OUTPUT_DIR}/image-\\d+-[0-9a-f]{8}\\.png$`, "m");

describe("generate_image", () => {
  it("posts the documented request and writes the decoded bytes under a generated name", async () => {
    const { call, requests, root, saved } = await setup([jsonResponse(imageResponse())]);

    const result = await call("generate_image", { prompt: "a red panda", size: "1K", n: 1 });

    expect(requests[0]).toMatchObject({
      url: IMAGES_URL,
      headers: { Authorization: `Bearer ${API_KEY}` },
      body: {
        model: "openai/gpt-image-2",
        prompt: "a red panda",
        size: "1K",
        n: 1,
        response_format: "b64_json",
      },
    });
    expect(result.isError).toBe(false);
    const [name] = await saved();
    expect(result.text).toMatch(PATH_LINE);
    expect(result.text).toContain("cost: $0.04");
    expect(await readFile(join(root, IMAGE_OUTPUT_DIR, name as string))).toEqual(PNG);
    expect(JSON.stringify(result)).not.toContain(API_KEY);
  });

  it("rejects a model outside the allow-list without calling the API", async () => {
    const { call, requests } = await setup([]);

    const result = await call("generate_image", { prompt: "x", model: "evil/model" });

    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain("openai/gpt-image-2");
    expect(requests).toEqual([]);
  });

  it("stops at the per-turn call cap", async () => {
    const { call, requests } = await setup([], {}, { maxCalls: 2 });

    await call("generate_image", { prompt: "a" });
    await call("generate_image", { prompt: "b" });
    const third = await call("generate_image", { prompt: "c" });

    expect(third).toMatchObject({ isError: true });
    expect(third.text).toContain("Do not retry");
    expect(requests).toHaveLength(2);
  });

  it("refuses further calls once the reported cost has reached the cap, even if the last call overshot it", async () => {
    const { call, requests } = await setup(
      [jsonResponse(imageResponse([{}], 0.03)), jsonResponse(imageResponse([{}], 0.5))],
      {},
      { maxCostUsd: 0.5, maxCalls: 10 },
    );

    const first = await call("generate_image", { prompt: "a" });
    const second = await call("generate_image", { prompt: "b" });
    const third = await call("generate_image", { prompt: "c" });

    expect(first.text).toContain("spent this turn: $0.03 of $0.5");
    expect(second.isError).toBe(false);
    expect(third).toMatchObject({ isError: true });
    expect(third.text).toContain("Stop generating images");
    expect(requests).toHaveLength(2);
  });

  it("applies the cost cap to edit_image as well", async () => {
    const { call, requests } = await setup(
      [jsonResponse(imageResponse([{}], 1))],
      {
        "in.png": "pixels",
      },
      { maxCostUsd: 1 },
    );

    await call("generate_image", { prompt: "a" });
    const edit = await call("edit_image", { prompt: "b", inputs: ["in.png"] });

    expect(edit).toMatchObject({ isError: true });
    expect(requests).toHaveLength(1);
  });

  it("does not track cost when no cap is set", async () => {
    const { call, requests } = await setup(
      [jsonResponse(imageResponse([{}], 1000)), jsonResponse(imageResponseWithoutCost())],
      {},
      { maxCalls: 10 },
    );

    const results = [await call("generate_image", { prompt: "a" })];
    results.push(await call("generate_image", { prompt: "b" }));
    results.push(await call("generate_image", { prompt: "c" }));

    expect(results.map((r) => r.isError)).toEqual([false, false, false]);
    expect(results.every((r) => !r.text.includes("spent this turn"))).toBe(true);
    expect(requests).toHaveLength(3);
  });

  it("stops when a capped call reports no cost, since the cap cannot be enforced", async () => {
    const { call, requests } = await setup(
      [jsonResponse(imageResponseWithoutCost())],
      {},
      {
        maxCostUsd: 5,
        maxCalls: 10,
      },
    );

    const first = await call("generate_image", { prompt: "a" });
    const second = await call("generate_image", { prompt: "b" });

    expect(first.isError).toBe(false);
    expect(first.text).toContain("cost not reported");
    expect(second).toMatchObject({ isError: true });
    expect(second.text).toContain("did not report its cost");
    expect(second.text).toContain("Stop generating images");
    expect(requests).toHaveLength(1);
  });

  it("requests no more images than the turn has left", async () => {
    const { call, requests } = await setup([], {}, { maxImages: 3 });

    await call("generate_image", { prompt: "a", n: 2 });
    await call("generate_image", { prompt: "b", n: 4 });

    expect(requests.map((r) => r.body.n)).toEqual([2, 1]);
  });

  it("skips an empty or oversized image and flags one too large to attach", async () => {
    const big = Buffer.alloc(OUTBOUND_FILE_BYTES + 1);
    const huge = Buffer.alloc(IMAGE_MAX_BYTES + 1);
    const { call, saved } = await setup([
      jsonResponse(
        imageResponse([{ bytes: big }, { bytes: huge }, { media_type: "image/svg+xml" }]),
      ),
    ]);

    const result = await call("generate_image", { prompt: "x", n: 3 });

    expect(await saved()).toHaveLength(1);
    expect(result.text).toContain("reply attachment limit");
    expect(result.text.match(/skipped an image/g)).toHaveLength(2);
  });

  it("times out through the abort signal", async () => {
    const { call } = await setup([hangUntilAborted], {}, { timeoutMs: 20 });

    const result = await call("generate_image", { prompt: "x" });

    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain("timed out");
  });

  it.each([
    [401, "key was rejected"],
    [402, "out of credits"],
    [429, "rate limited"],
    [400, "Invalid request parameters"],
    [502, "one retry"],
  ])("maps HTTP %i to an actionable error", async (status, expected) => {
    const body = { error: { code: status, message: "Invalid request parameters" } };
    const { call } = await setup([jsonResponse(body, status)]);

    const result = await call("generate_image", { prompt: "x" });

    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain(expected);
    expect(result.text).toContain(`HTTP ${status}`);
  });

  it("reports a response without inline image data", async () => {
    const { call } = await setup([
      jsonResponse({ created: 1, data: [{ url: "https://x/y.png" }] }),
    ]);

    const result = await call("generate_image", { prompt: "x" });

    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain("no inline image data");
  });
});

describe("edit_image", () => {
  it("sends a workspace image as a data URL reference", async () => {
    const { call, requests } = await setup([], { "art/in.png": "pixels" });

    const result = await call("edit_image", { prompt: "make it blue", inputs: ["art/in.png"] });

    expect(result.isError).toBe(false);
    expect(requests[0]?.body.input_references).toEqual([
      {
        type: "image_url",
        image_url: { url: `data:image/png;base64,${Buffer.from("pixels").toString("base64")}` },
      },
    ]);
  });

  it.each([
    ["../outside.png"],
    ["/etc/passwd.png"],
    [".hidden/in.png"],
    ["art/notes.txt"],
    ["missing.png"],
  ])("refuses the input %s without calling the API", async (input) => {
    const { call, requests } = await setup([], { "art/notes.txt": "x", ".hidden/in.png": "x" });

    const result = await call("edit_image", { prompt: "x", inputs: [input] });

    expect(result).toMatchObject({ isError: true });
    expect(requests).toEqual([]);
  });

  it.each(UNSAFE_PATHS)("refuses the unsafe input %s without calling the API", async (input) => {
    const { root } = await workspaceWithUnsafePaths();
    const { call, requests } = await setup([], {}, { workspace: root });

    const result = await call("edit_image", { prompt: "x", inputs: [input] });

    expect(result).toMatchObject({ isError: true });
    expect(requests).toEqual([]);
  });
});

describe("the output directory", () => {
  it("refuses a link to a directory outside the workspace and writes nothing through it", async () => {
    const { root, outside } = await workspaceWithUnsafePaths();
    await symlink(outside, join(root, IMAGE_OUTPUT_DIR));
    const { call, requests } = await setup([], {}, { workspace: root });

    const result = await call("generate_image", { prompt: "x" });

    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain("real directory");
    expect(await readdir(outside)).toEqual(["sentinel.png", "sentinel.txt"]);
    expect(requests).toEqual([]);
  });

  it("refuses a regular file in its place", async () => {
    const { call } = await setup([], { [IMAGE_OUTPUT_DIR]: "not a directory" });

    const result = await call("generate_image", { prompt: "x" });

    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain("real directory");
  });

  it("reuses a real directory that already exists", async () => {
    const { call, saved } = await setup([], { [`${IMAGE_OUTPUT_DIR}/earlier.png`]: "old" });

    const result = await call("generate_image", { prompt: "x" });

    expect(result.isError).toBe(false);
    expect(await saved()).toHaveLength(2);
  });
});
