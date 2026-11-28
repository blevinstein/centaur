import { optionalPositiveNumberEnv, requireEnv, requirePositiveIntEnv } from "../workflows/env.js";
import { serveImageServer } from "./image-server.js";
import { IMAGE_SERVER_ENV } from "./server-config.js";

serveImageServer({
  apiKey: requireEnv(IMAGE_SERVER_ENV.apiKey),
  workspace: requireEnv(IMAGE_SERVER_ENV.workspace),
  model: requireEnv(IMAGE_SERVER_ENV.model),
  allowedModels: requireEnv(IMAGE_SERVER_ENV.allowedModels).split(","),
  maxCalls: requirePositiveIntEnv(IMAGE_SERVER_ENV.maxCalls),
  maxImages: requirePositiveIntEnv(IMAGE_SERVER_ENV.maxImages),
  maxCostUsd: optionalPositiveNumberEnv(IMAGE_SERVER_ENV.maxCostUsd),
}).catch((error) => {
  process.stderr.write(`centaur-images: ${error instanceof Error ? error.message : "failed"}\n`);
  process.exit(1);
});
