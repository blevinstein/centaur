export const CHAT_SERVER_NAME = "centaur-chat";

/** Environment variables the turn's `mcp.json` passes to the chat server process. */
export const CHAT_SERVER_ENV = {
  stateDir: "CENTAUR_TURN_STATE_DIR",
  maxThreads: "CENTAUR_CHAT_MAX_THREADS",
  maxMessages: "CENTAUR_CHAT_MAX_MESSAGES",
  slackSearch: "CENTAUR_CHAT_SLACK_SEARCH",
} as const;

export const IMAGE_SERVER_NAME = "centaur-images";

/** The only environment variable image generation reads its key from. */
export const IMAGE_API_KEY_SECRET = "OPENROUTER_API_KEY";

/** Workspace-relative directory the image server writes to; never committed by `push`. */
export const IMAGE_OUTPUT_DIR = "centaur-images";

/** Environment variables the turn's `mcp.json` passes to the image server process. */
export const IMAGE_SERVER_ENV = {
  apiKey: IMAGE_API_KEY_SECRET,
  workspace: "CENTAUR_WORKSPACE",
  model: "CENTAUR_IMAGE_MODEL",
  allowedModels: "CENTAUR_IMAGE_ALLOWED_MODELS",
  maxCalls: "CENTAUR_IMAGE_MAX_CALLS",
  maxImages: "CENTAUR_IMAGE_MAX_IMAGES",
  maxCostUsd: "CENTAUR_IMAGE_MAX_COST_USD",
} as const;
