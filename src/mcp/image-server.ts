import { randomUUID } from "node:crypto";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { OUTBOUND_FILE_BYTES } from "../poster-contract.js";
import { SafeError } from "../workflows/safe-error.js";
import { readWorkspaceFile } from "../workflows/workspace-file.js";
import { type ImageRequest, requestImages } from "./image-client.js";
import { IMAGE_OUTPUT_DIR, IMAGE_SERVER_NAME } from "./server-config.js";

export const IMAGE_MAX_BYTES = 16 * 1024 * 1024;
export const PROMPT_MAX = 4000;
export const EDIT_INPUTS_MAX = 4;
export const PER_CALL_IMAGES_MAX = 4;

const OUTPUT_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};
const INPUT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

export interface ImageServerDeps {
  apiKey: string;
  workspace: string;
  model: string;
  allowedModels: string[];
  maxCalls: number;
  maxImages: number;
  /** Cap on the summed reported cost; checked before each call, so one call can overshoot it. */
  maxCostUsd?: number | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const text = (value: string, isError = false) => ({
  content: [{ type: "text" as const, text: value }],
  ...(isError && { isError }),
});

const generationShape = {
  prompt: z.string().min(1).max(PROMPT_MAX),
  model: z
    .string()
    .optional()
    .describe("One of the allowed models; defaults to the configured one."),
  n: z.number().int().min(1).max(PER_CALL_IMAGES_MAX).optional().describe("Images (default 1)."),
  size: z
    .string()
    .optional()
    .describe('A tier such as "1K" or "2K", or pixels such as "1024x1024"; varies by model.'),
  aspect_ratio: z.string().optional().describe('For example "1:1" or "16:9".'),
  quality: z.enum(["auto", "low", "medium", "high"]).optional(),
  output_format: z
    .enum(["png", "jpeg", "webp"])
    .optional()
    .describe("jpeg and webp are smaller to attach."),
};

type GenerationArgs = Omit<ImageRequest, "references" | "model" | "n"> & {
  model?: string | undefined;
  n?: number | undefined;
};

export function createImageServer(deps: ImageServerDeps) {
  const outputDir = join(deps.workspace, IMAGE_OUTPUT_DIR);
  let calls = 0;
  let images = 0;
  let spent = 0;
  let costUnknown = false;

  const toDataUrl = async (name: string) => {
    const type = INPUT_TYPES[extname(name).slice(1).toLowerCase()];
    const read = type
      ? await readWorkspaceFile(deps.workspace, name, OUTBOUND_FILE_BYTES).catch(() => undefined)
      : undefined;
    if (!type || !read) {
      throw new SafeError(
        `${name} is not a png, jpeg or webp workspace file within ${OUTBOUND_FILE_BYTES} bytes`,
      );
    }
    return `data:${type};base64,${read.bytes.toString("base64")}`;
  };

  const ensureOutputDir = async () => {
    await mkdir(outputDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!(await lstat(outputDir)).isDirectory()) {
      throw new SafeError(`${IMAGE_OUTPUT_DIR} must be a real directory, not a link or a file`);
    }
  };

  const save = async ({ bytes, mediaType }: { bytes: Buffer; mediaType: string }) => {
    const extension = OUTPUT_EXTENSIONS[mediaType];
    if (!extension || bytes.length === 0 || bytes.length > IMAGE_MAX_BYTES) {
      return `skipped an image (${mediaType}, ${bytes.length} bytes): empty, too large or unsupported`;
    }
    const name = `image-${Date.now()}-${randomUUID().slice(0, 8)}.${extension}`;
    await writeFile(join(outputDir, name), bytes, { flag: "wx" });
    images += 1;
    return `${IMAGE_OUTPUT_DIR}/${name}${
      bytes.length > OUTBOUND_FILE_BYTES
        ? ` (over the ${OUTBOUND_FILE_BYTES}-byte reply attachment limit; request jpeg or webp or a smaller size)`
        : ""
    }`;
  };

  const run = async (args: GenerationArgs, inputs?: string[]) => {
    try {
      const model = args.model ?? deps.model;
      if (!deps.allowedModels.includes(model)) {
        return text(
          `Model ${model} is not allowed. Allowed: ${deps.allowedModels.join(", ")}.`,
          true,
        );
      }
      if (calls >= deps.maxCalls || images >= deps.maxImages) {
        return text(
          `The image budget for this turn is used up (${deps.maxCalls} calls, ${deps.maxImages} images). Do not retry.`,
          true,
        );
      }
      if (deps.maxCostUsd !== undefined && (spent >= deps.maxCostUsd || costUnknown)) {
        return text(
          costUnknown
            ? `A previous image call did not report its cost, so the $${deps.maxCostUsd} cost cap for this turn cannot be enforced. Stop generating images and tell the user. Do not retry.`
            : `The $${deps.maxCostUsd} image cost cap for this turn is reached ($${spent} spent). Stop generating images and tell the user. Do not retry.`,
          true,
        );
      }
      const references = inputs && (await Promise.all(inputs.map(toDataUrl)));
      await ensureOutputDir();
      calls += 1;
      const n = Math.min(args.n ?? 1, deps.maxImages - images);
      const result = await requestImages(
        { ...args, model, n, references },
        {
          apiKey: deps.apiKey,
          ...(deps.fetch && { fetch: deps.fetch }),
          ...(deps.timeoutMs && { timeoutMs: deps.timeoutMs }),
        },
      );
      const lines: string[] = [];
      for (const image of result.images.slice(0, n)) lines.push(await save(image));
      if (result.cost === undefined) costUnknown = true;
      else spent += result.cost;
      const cost = result.cost === undefined ? "" : `\ncost: $${result.cost}`;
      const note =
        deps.maxCostUsd === undefined
          ? ""
          : result.cost === undefined
            ? "\ncost not reported: the cost cap cannot be enforced, so no more images can be generated this turn"
            : `\nspent this turn: $${spent} of $${deps.maxCostUsd}`;
      return text(`Results:\n${lines.join("\n")}${cost}${note}`);
    } catch (error) {
      const detail = error instanceof SafeError ? error.message : (error as Error).name;
      process.stderr.write(`${IMAGE_SERVER_NAME}: failed: ${detail}\n`);
      return text(`The image request failed: ${detail}`, true);
    }
  };

  const server = new McpServer({ name: IMAGE_SERVER_NAME, version: "0.0.0" });
  const annotations = { readOnlyHint: false, openWorldHint: true };
  server.registerTool(
    "generate_image",
    {
      description: `Generates images from a text prompt with OpenRouter and saves them under ${IMAGE_OUTPUT_DIR}/ in the workspace, returning the paths. Each call costs money and a turn has a call and image budget.`,
      inputSchema: generationShape,
      annotations,
    },
    (args) => run(args),
  );
  server.registerTool(
    "edit_image",
    {
      description: `Edits or restyles png, jpeg or webp workspace images by prompt (image-to-image) and saves the results under ${IMAGE_OUTPUT_DIR}/. Support depends on the model.`,
      inputSchema: {
        ...generationShape,
        inputs: z
          .array(z.string())
          .min(1)
          .max(EDIT_INPUTS_MAX)
          .describe("Workspace-relative paths of the images to edit."),
      },
      annotations,
    },
    ({ inputs, ...args }) => run(args, inputs),
  );
  return server;
}

/** Serves the image tools over stdio; stdout carries the protocol, so nothing else may write to it. */
export async function serveImageServer(deps: ImageServerDeps) {
  await createImageServer(deps).connect(new StdioServerTransport());
}
