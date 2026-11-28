import { z } from "zod";
import { slug } from "./config/index.js";
import { selfIdentitySchema } from "./self-identity.js";
import { threadKey } from "./thread-key.js";

/** The `client_payload` of the `centaur-message` repository dispatch: sent by the Lambda, read by the runner. */
export const dispatchPayload = z.object({
  bot: slug,
  thread_id: z.string().min(1),
  /** Opaque hash of bot and thread ID for public GitHub names; read by the consumer workflow, not the runner. */
  thread_key: z.string().min(1).optional(),
  message_id: z.string().min(1).optional(),
  /** Absent from older receivers; a malformed value is ignored rather than failing the turn. */
  self: selfIdentitySchema.optional().catch(undefined),
});

export type DispatchPayload = z.input<typeof dispatchPayload>;

export const buildDispatchPayload = (bot: string, threadId: string, messageId: string) =>
  ({
    bot,
    thread_id: threadId,
    thread_key: threadKey(bot, threadId),
    message_id: messageId,
  }) satisfies DispatchPayload;
