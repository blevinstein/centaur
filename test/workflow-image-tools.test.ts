import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { IMAGE_SERVER_ENV } from "../src/mcp/server-config.js";
import { IMAGE_SERVER_ENTRY } from "../src/workflows/mcp-config.js";
import { MCP_CONFIG_FILE, prepare } from "../src/workflows/prepare.js";
import { envRef } from "./helpers/config-fixtures.js";
import { IMAGE_CONFIG, IMAGE_KEY_ENV as KEY } from "./helpers/image-fixtures.js";
import { setup } from "./helpers/turn-fixtures.js";
import { configText, message } from "./helpers/workflow-fixtures.js";

const TOOLS_RULE = "mcp__centaur-images__*";

describe("prepare with image generation", () => {
  it("starts nothing by default", async () => {
    const { deps } = await setup([message("1", "hi")]);

    const out = await prepare(deps({ env: KEY }));

    expect(out.claude_args).not.toContain(TOOLS_RULE);
    expect(out.claude_args).not.toContain("--mcp-config");
    expect(out.image_generation).toBe(false);
  });

  it("starts the built-in server with a key reference, never the key", async () => {
    const { deps, root } = await setup([message("1", "hi")], configText(IMAGE_CONFIG));

    const out = await prepare(deps({ env: KEY }));

    const written = await readFile(join(root, MCP_CONFIG_FILE), "utf8");
    expect(JSON.parse(written).mcpServers["centaur-images"]).toEqual({
      type: "stdio",
      command: "node",
      args: [IMAGE_SERVER_ENTRY],
      env: {
        [IMAGE_SERVER_ENV.apiKey]: envRef("OPENROUTER_API_KEY"),
        [IMAGE_SERVER_ENV.workspace]: root,
        [IMAGE_SERVER_ENV.model]: "openai/gpt-image-2",
        [IMAGE_SERVER_ENV.allowedModels]: "openai/gpt-image-2",
        [IMAGE_SERVER_ENV.maxCalls]: "2",
        [IMAGE_SERVER_ENV.maxImages]: "8",
      },
    });
    expect(written).not.toContain(KEY.OPENROUTER_API_KEY);
    expect(out.claude_args).toContain(TOOLS_RULE);
    expect(out.image_generation).toBe(true);
  });

  it("passes the cost cap to the server only when configured", async () => {
    const { deps, root } = await setup(
      [message("1", "hi")],
      configText(IMAGE_CONFIG.replace("max_calls: 2", "max_calls: 2, max_cost_usd: 1.5")),
    );

    await prepare(deps({ env: KEY }));

    const written = await readFile(join(root, MCP_CONFIG_FILE), "utf8");
    expect(JSON.parse(written).mcpServers["centaur-images"].env).toMatchObject({
      [IMAGE_SERVER_ENV.maxCostUsd]: "1.5",
    });
  });

  it("rejects a config that names another secret as the image key", async () => {
    const config = configText(`${IMAGE_CONFIG.slice(0, -1)}, api_key_secret: ANTHROPIC_API_KEY}`);
    const { deps } = await setup([message("1", "hi")], config);

    await expect(prepare(deps({ env: { ...KEY, ANTHROPIC_API_KEY: "k" } }))).rejects.toThrow(
      /api_key_secret/,
    );
  });

  it("fails before any poster call when the key is unset", async () => {
    const { deps } = await setup([message("1", "hi")], configText(IMAGE_CONFIG));

    await expect(prepare(deps({ env: {} }))).rejects.toThrow(/OPENROUTER_API_KEY.*not set/);
  });

  it("rejects an mcp_servers entry that takes the built-in name", async () => {
    const config = configText(
      `${IMAGE_CONFIG}\nmcp_servers:\n  centaur-images: {command: node}`,
    ).replace("Read,Edit", `Read,${TOOLS_RULE}`);
    const { deps } = await setup([message("1", "hi")], config);

    await expect(prepare(deps({ env: KEY }))).rejects.toThrow(/must not define "centaur-images"/);
  });
});
