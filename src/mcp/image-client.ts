import { z } from "zod";
import { firstLine } from "../text.js";
import { SafeError } from "../workflows/safe-error.js";

export const IMAGES_URL = "https://openrouter.ai/api/v1/images";
export const IMAGE_TIMEOUT_MS = 120_000;

export interface ImageRequest {
  model: string;
  prompt: string;
  n: number;
  size?: string | undefined;
  aspect_ratio?: string | undefined;
  quality?: string | undefined;
  output_format?: string | undefined;
  /** Base64 data URLs of the images to edit. */
  references?: string[] | undefined;
}

export interface GeneratedImage {
  bytes: Buffer;
  mediaType: string;
}

const responseSchema = z.object({
  data: z.array(z.object({ b64_json: z.string().min(1), media_type: z.string().optional() })),
  usage: z.object({ cost: z.number().nonnegative().optional().catch(undefined) }).optional(),
});

const errorSchema = z.object({ error: z.object({ message: z.string().optional() }) });

const STATUS_HINTS: Record<number, string> = {
  400: "OpenRouter rejected the request (check the model, size and options for this model)",
  401: "the OpenRouter API key was rejected; do not retry",
  402: "the OpenRouter account is out of credits; do not retry",
  403: "the OpenRouter key may not use this endpoint; do not retry",
  404: "the model was not found on OpenRouter",
  413: "the request was too large; use fewer or smaller reference images",
  429: "OpenRouter rate limited the request; stop generating images for this turn",
  524: "the provider timed out; one retry is reasonable",
};

const failure = (status: number, body: unknown) => {
  const detail = errorSchema.safeParse(body).data?.error.message;
  const hint =
    STATUS_HINTS[status] ??
    (status >= 500 ? "the provider failed; one retry is reasonable" : "the request failed");
  return new SafeError(`${hint} (HTTP ${status}${detail ? `: ${firstLine(detail, 200)}` : ""})`);
};

/** Calls the OpenRouter Images API for inline base64 results; every failure is a `SafeError`. */
export async function requestImages(
  request: ImageRequest,
  options: { apiKey: string; fetch?: typeof fetch; timeoutMs?: number },
): Promise<{ images: GeneratedImage[]; cost: number | undefined }> {
  const { references, ...fields } = request;
  const body = {
    ...fields,
    response_format: "b64_json",
    ...(references?.length && {
      input_references: references.map((url) => ({ type: "image_url", image_url: { url } })),
    }),
  };
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(IMAGES_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${options.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? IMAGE_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = (error as Error).name === "TimeoutError";
    throw new SafeError(
      timedOut
        ? "the image request timed out; one retry with a smaller request is reasonable"
        : "the image request could not reach OpenRouter",
    );
  }
  const json: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throw failure(response.status, json);
  const parsed = responseSchema.safeParse(json);
  if (!parsed.success || parsed.data.data.length === 0) {
    throw new SafeError("OpenRouter returned no inline image data for this model");
  }
  return {
    images: parsed.data.data.map((item) => ({
      bytes: Buffer.from(item.b64_json, "base64"),
      mediaType: item.media_type ?? "image/png",
    })),
    cost: parsed.data.usage?.cost,
  };
}
