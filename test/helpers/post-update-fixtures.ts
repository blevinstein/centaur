import { GARDEN_THREAD, SLACK_THREAD } from "./chat-context-fixtures.js";
import { GARDEN_REPOSITORY, posterSetup } from "./poster-fixtures.js";

export const UPDATE = {
  operation: "post-update",
  token: "jwt",
  bot: "garden",
  threadId: GARDEN_THREAD,
  text: "Running the build now.",
} as const;

export const SLACK_UPDATE = { ...UPDATE, bot: "notes", threadId: SLACK_THREAD } as const;

/** A chat that is neither approved nor blocked, as a direct message with the bot is. */
export const DM_THREAD = "telegram:555";

export const updateSetup = (options: { repository?: string } = {}) =>
  posterSetup({ repository: options.repository ?? GARDEN_REPOSITORY });
